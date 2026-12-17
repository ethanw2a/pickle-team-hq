/*!
 * Pickle HQ — 저장소 어댑터
 *
 * Supabase public.pickle_items 한 테이블을 방(room) 단위로 나눠 씁니다.
 *   id         text        항목 id (앱에서 만듭니다)
 *   room       text        방 코드 (예: hq-main)
 *   kind       text        member | task | chat | note
 *   data       jsonb       항목 내용 (아래 표준 JSON)
 *   updated_at timestamptz 서버가 채웁니다
 *
 * 두 가지 모드를 같은 API 로 제공합니다.
 *   · supabase : REST 로 읽고 쓰고, Realtime 으로 실시간 구독 (기본)
 *   · local    : 브라우저에만 저장 (?local=1, 오프라인 데모용)
 *
 *   store.start({ onItems, onStatus, onPresence }) -> Promise
 *   store.put(item)   -> Promise   (같은 id 면 덮어쓰기)
 *   store.remove(id)  -> Promise
 *   store.stop()
 */
(function (global) {
  'use strict';

  var TABLE = (global.PICKLE_HQ_CONFIG && global.PICKLE_HQ_CONFIG.table) || 'pickle_items';
  var SUPABASE_SDK = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js';
  var POLL_MS = 4000;

  /* ───────────────────────────── 공통 도우미 ───────────────────────────── */

  function sanitizeRoom(value) {
    var v = String(value == null ? '' : value).toLowerCase().trim();
    v = v.replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    return v.slice(0, 40);
  }

  function uid(prefix) {
    var rnd = Math.random().toString(36).slice(2, 8);
    return (prefix ? prefix + '-' : '') + Date.now().toString(36) + '-' + rnd;
  }

  function rowToItem(row) {
    var data = row && row.data && typeof row.data === 'object' ? row.data : {};
    return Object.assign({}, data, {
      id: row.id,
      kind: row.kind || data.kind || 'item',
      updatedAt: row.updated_at || data.updatedAt || null
    });
  }

  function cleanMap(raw) {
    var out = {};
    if (!raw || typeof raw !== 'object') return out;
    Object.keys(raw).forEach(function (id) {
      var v = raw[id];
      if (v && typeof v === 'object') {
        if (!v.id) v = Object.assign({}, v, { id: id });
        out[id] = v;
      }
    });
    return out;
  }

  function hostOf(url) {
    return String(url || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  }

  /* ───────────────────────────── Supabase 모드 ───────────────────────────── */

  var sdkPromise = null;
  function loadSdk() {
    if (global.supabase && typeof global.supabase.createClient === 'function') {
      return Promise.resolve();
    }
    if (sdkPromise) return sdkPromise;
    sdkPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = SUPABASE_SDK;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () {
        sdkPromise = null;
        reject(new Error('supabase-js 를 불러오지 못했어요.'));
      };
      document.head.appendChild(s);
    });
    return sdkPromise;
  }

  function createSupabaseStore(room, cfg) {
    var base = String(cfg.url || '').replace(/\/+$/, '') + '/rest/v1/' + TABLE;
    var key = String(cfg.anonKey || '');
    var roomKey = cfg && cfg.roomKey ? String(cfg.roomKey) : '';
    var items = {};
    var pending = {};      // 아직 서버에 안 닿은 id (낙관적 반영 보호)
    var handlers = {};
    var client = null;
    var channel = null;
    var pollTimer = null;
    var stopped = false;
    var realtimeOn = false;
    var subStatus = null;
    var pendingPresence = null;
    var lastSig = null;

    function headers(extra) {
      var h = {
        apikey: key,
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json'
      };
      if (roomKey) h['x-room-key'] = roomKey;
      return Object.assign(h, extra || {});
    }

    function status(next) {
      if (!stopped && handlers.onStatus) handlers.onStatus(next);
    }

    function emit() {
      if (!stopped && handlers.onItems) handlers.onItems(Object.assign({}, items));
    }

    function emitPresence(map) {
      if (!stopped && handlers.onPresence) handlers.onPresence(map || {});
    }

    function roomQuery(extra) {
      return 'room=eq.' + encodeURIComponent(room) + (extra ? '&' + extra : '');
    }

    function fetchAll() {
      return fetch(base + '?select=id,kind,data,updated_at&' + roomQuery('limit=2000'), {
        headers: headers(),
        cache: 'no-store'
      }).then(function (res) {
        if (!res.ok) {
          return res.text().then(function (t) {
            throw new Error('읽기 실패 (' + res.status + ') ' + t.slice(0, 180));
          });
        }
        return res.json();
      }).then(function (rows) {
        var list = Array.isArray(rows) ? rows : [];
        var sig = list.map(function (r) { return (r && r.id) + '@' + ((r && r.updated_at) || ''); }).sort().join('|');
        if (sig === lastSig) return items;
        lastSig = sig;
        var next = {};
        list.forEach(function (row) {
          if (!row || !row.id) return;
          if (pending[row.id]) return;
          next[row.id] = rowToItem(row);
        });
        Object.keys(pending).forEach(function (id) {
          if (items[id]) next[id] = items[id];
        });
        items = next;
        emit();
        return items;
      });
    }

    function start(h) {
      handlers = h || {};
      lastSig = null;
      status({ state: 'connecting', mode: 'supabase', detail: hostOf(cfg.url) });
      return fetchAll().then(function () {
        status({ state: 'connected', mode: 'supabase', detail: hostOf(cfg.url), realtime: false });
        // Realtime postgres_changes 는 x-room-key 헤더를 싣지 못해 RLS 를 통과하지 못한다.
        // 그래서 4초마다 REST 로 다시 읽어 동기화한다. (Realtime 채널은 presence 용으로 유지)
        startPolling();
        return loadSdk().then(bindRealtime).catch(function () {
          status({
            state: 'polling',
            mode: 'supabase',
            detail: hostOf(cfg.url),
            message: '실시간 채널 없이 4초마다 새로 고칩니다.'
          });
        });
      }).catch(function (err) {
        status({
          state: 'error',
          mode: 'supabase',
          detail: hostOf(cfg.url),
          message: err && err.message ? err.message : 'Supabase에 연결하지 못했어요.'
        });
        startPolling();
      });
    }

    function bindRealtime() {
      return new Promise(function (resolve, reject) {
        client = global.supabase.createClient(cfg.url, key, {
          auth: { persistSession: false, autoRefreshToken: false }
        });
        channel = client.channel('pickle-hq-' + room, {
          config: { presence: { key: 'hq-' + Math.random().toString(36).slice(2, 10) } }
        });

        channel.on('postgres_changes', {
          event: '*',
          schema: 'public',
          table: TABLE,
          filter: 'room=eq.' + room
        }, function (payload) {
          if (!payload) return;
          if (payload.eventType === 'DELETE') {
            var oldId = payload.old && payload.old.id;
            if (oldId) delete items[oldId];
          } else if (payload.new && payload.new.id) {
            if (pending[payload.new.id]) return;
            items[payload.new.id] = rowToItem(payload.new);
          }
          emit();
        });

        channel.on('presence', { event: 'sync' }, function () {
          var state = {};
          try { state = channel.presenceState() || {}; } catch (e) { state = {}; }
          var map = {};
          Object.keys(state).forEach(function (k) {
            var list = state[k] || [];
            var last = list[list.length - 1];
            if (last && (last.name || last.clientId)) {
              map[last.clientId || k] = { name: last.name || '', role: last.role || '', at: last.at || null };
            }
          });
          emitPresence(map);
        });

        channel.subscribe(function (s) {
          if (stopped) return;
          subStatus = s;
          if (s === 'SUBSCRIBED') {
            realtimeOn = true;
            status({ state: 'connected', mode: 'supabase', detail: hostOf(cfg.url), realtime: true });
            if (pendingPresence) {
              try { channel.track(pendingPresence); } catch (e) { /* noop */ }
            }
            resolve(true);
          } else if (s === 'CHANNEL_ERROR' || s === 'TIMED_OUT' || s === 'CLOSED') {
            if (!realtimeOn) return; // 첫 구독 실패는 바깥에서 처리
            realtimeOn = false;
            status({
              state: 'polling',
              mode: 'supabase',
              detail: hostOf(cfg.url),
              message: '실시간 연결이 끊겼지만 4초마다 새로 고쳐요.'
            });
            startPolling();
          }
        });

        setTimeout(function () {
          if (!realtimeOn) reject(new Error('realtime timeout'));
        }, 9000);
      }).catch(function (err) {
        startPolling();
        throw err;
      });
    }

    function startPolling() {
      if (pollTimer || stopped) return;
      pollTimer = setInterval(function () {
        if (global.document && global.document.visibilityState === 'hidden') return;
        fetchAll().catch(function () { /* 조용히 */ });
      }, POLL_MS);
    }

    function stopPolling() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    }

    function track(presence) {
      pendingPresence = presence || {};
      if (!channel || subStatus !== 'SUBSCRIBED') return;
      try { channel.track(pendingPresence); } catch (e) { /* noop */ }
    }

    function put(item) {
      var id = item.id || uid(item.kind);
      var full = Object.assign({}, item, { id: id });
      items[id] = full;
      pending[id] = true;
      emit();
      var row = {
        id: id,
        room: room,
        kind: full.kind || 'item',
        data: full,
        updated_at: new Date().toISOString()
      };
      return fetch(base + '?on_conflict=id', {
        method: 'POST',
        headers: headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(row)
      }).then(function (res) {
        if (!res.ok) {
          return res.text().then(function (t) {
            throw new Error('저장 실패 (' + res.status + ') ' + t.slice(0, 180));
          });
        }
        delete pending[id];
        return full;
      }).catch(function (err) {
        delete pending[id];
        fetchAll().catch(function () {});
        throw err;
      });
    }

    function remove(id) {
      if (items[id]) delete items[id];
      pending[id] = true;
      emit();
      return fetch(base + '?id=eq.' + encodeURIComponent(id) + '&' + roomQuery(), {
        method: 'DELETE',
        headers: headers({ Prefer: 'return=minimal' })
      }).then(function (res) {
        delete pending[id];
        if (!res.ok) {
          return res.text().then(function (t) {
            throw new Error('삭제 실패 (' + res.status + ') ' + t.slice(0, 180));
          });
        }
      }).catch(function (err) {
        delete pending[id];
        fetchAll().catch(function () {});
        throw err;
      });
    }

    return {
      mode: 'supabase',
      room: room,
      start: start,
      put: put,
      remove: remove,
      track: track,
      refresh: fetchAll,
      stop: function () {
        stopped = true;
        stopPolling();
        try { if (channel && client) client.removeChannel(channel); } catch (e) { /* noop */ }
        channel = null;
        client = null;
        handlers = {};
      }
    };
  }

  /* ───────────────────────────── 로컬 모드 ───────────────────────────── */

  function createLocalStore(room) {
    var key = 'pickle-hq:data:' + room;
    var tag = 'tab-' + Math.random().toString(36).slice(2);
    var handlers = {};
    var channel = null;
    var storageHandler = null;
    var stopped = false;

    function readAll() {
      try { return cleanMap(JSON.parse(global.localStorage.getItem(key) || '{}')); }
      catch (e) { return {}; }
    }

    function writeAll(map) {
      try { global.localStorage.setItem(key, JSON.stringify(map)); } catch (e) { /* noop */ }
    }

    function emit() {
      if (!stopped && handlers.onItems) handlers.onItems(readAll());
    }

    function announce() {
      if (channel) {
        try { channel.postMessage({ tag: tag }); } catch (e) { /* noop */ }
      }
    }

    return {
      mode: 'local',
      room: room,
      start: function (h) {
        handlers = h || {};
        if (handlers.onStatus) {
          handlers.onStatus({ state: 'local', mode: 'local', realtime: false, message: '이 브라우저에만 저장하는 로컬 모드' });
        }
        if (typeof global.BroadcastChannel === 'function') {
          channel = new global.BroadcastChannel('pickle-hq:' + room);
          channel.onmessage = function (ev) {
            if (!ev.data || ev.data.tag !== tag) emit();
          };
        }
        storageHandler = function (ev) { if (ev.key === key) emit(); };
        global.addEventListener('storage', storageHandler);
        setTimeout(emit, 0);
        if (handlers.onPresence) handlers.onPresence({});
        return Promise.resolve();
      },
      put: function (item) {
        var map = readAll();
        var id = item.id || uid(item.kind);
        map[id] = Object.assign({}, item, { id: id });
        writeAll(map);
        announce();
        emit();
        return Promise.resolve(map[id]);
      },
      remove: function (id) {
        var map = readAll();
        delete map[id];
        writeAll(map);
        announce();
        emit();
        return Promise.resolve();
      },
      track: function () {},
      refresh: function () { emit(); return Promise.resolve(); },
      stop: function () {
        stopped = true;
        if (channel) { try { channel.close(); } catch (e) { /* noop */ } }
        if (storageHandler) global.removeEventListener('storage', storageHandler);
        handlers = {};
      }
    };
  }

  /* ───────────────────────────── 진입점 ───────────────────────────── */

  function createStore(room, cfg, opts) {
    var useLocal = opts && opts.local;
    var sb = cfg && cfg.supabase;
    if (useLocal || !sb || !sb.url || !sb.anonKey) return createLocalStore(room);
    return createSupabaseStore(room, Object.assign({}, sb, { roomKey: (opts && opts.roomKey) || '' }));
  }

  /* ───────────────────────────── 방 키 RPC ───────────────────────────── */

  function rpc(cfg, name, body, key) {
    var url = String(cfg.url || '').replace(/\/+$/, '') + '/rest/v1/rpc/' + name;
    var h = {
      apikey: cfg.anonKey,
      Authorization: 'Bearer ' + cfg.anonKey,
      'Content-Type': 'application/json'
    };
    if (key) h['x-room-key'] = key;
    return fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body || {}) }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) { throw new Error('RPC 실패 (' + res.status + ') ' + t.slice(0, 140)); });
      }
      return res.json();
    });
  }

  function checkRoomKey(room, cfg, key) {
    var sb = cfg && cfg.supabase;
    if (!sb || !sb.url || !sb.anonKey) return Promise.reject(new Error('Supabase 설정이 없어요.'));
    return rpc(sb, 'has_room_access', { target_room: room }, String(key || '')).then(function (v) { return v === true; });
  }

  function registerRoomKey(room, cfg, key) {
    var sb = cfg && cfg.supabase;
    if (!sb || !sb.url || !sb.anonKey) return Promise.reject(new Error('Supabase 설정이 없어요.'));
    return rpc(sb, 'register_room_key', { target_room: room, new_key: String(key || '') }).then(function (v) { return v === true; });
  }

  global.PickleHQStore = {
    create: createStore,
    sanitizeRoom: sanitizeRoom,
    uid: uid,
    checkRoomKey: checkRoomKey,
    registerRoomKey: registerRoomKey,
    table: TABLE
  };
})(window);
