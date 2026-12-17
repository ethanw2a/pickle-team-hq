/*!
 * Pickle HQ — 피클 합동 작업실 · 앱 로직
 * 외부 프레임워크 없이 동작합니다.
 */
(function () {
  'use strict';

  var CFG = window.PICKLE_HQ_CONFIG || {};
  var params = new URLSearchParams(location.search);
  var LOCAL = params.get('local') === '1';
  var room = window.PickleHQStore.sanitizeRoom(params.get('room') || CFG.defaultRoom || 'hq-main') || 'hq-main';

  /* ── 방 키(x-room-key) ──────────────────────────────────────
   * 방 키는 공개 저장소(config.js)에 없다. ?key=... 로 처음 전달하면
   * 이 브라우저 localStorage 에 저장하고 주소에서 지운다. */
  var KEY_PREFIX = 'pickle-hq:room-key:';
  var urlKey = params.get('key') || '';
  if (urlKey) {
    try { localStorage.setItem(KEY_PREFIX + room, urlKey); } catch (e) { /* noop */ }
    params.delete('key');
    try {
      var cleanQuery = params.toString();
      history.replaceState(null, '', location.pathname + (cleanQuery ? '?' + cleanQuery : '') + location.hash);
    } catch (e2) { /* noop */ }
  }
  function loadRoomKey(roomId) {
    try { return localStorage.getItem(KEY_PREFIX + roomId) || ''; } catch (e) { return ''; }
  }
  function saveRoomKey(roomId, key) {
    try { localStorage.setItem(KEY_PREFIX + roomId, key); } catch (e) { /* noop */ }
  }
  function clearRoomKey(roomId) {
    try { localStorage.removeItem(KEY_PREFIX + roomId); } catch (e) { /* noop */ }
  }
  var ROOM_KEY = LOCAL ? '' : (urlKey || loadRoomKey(room));

  var KNOWN = CFG.knownPickles || ['뚠뚠', '카카'];
  var ROLES = CFG.roles || ['대장', '실행', '지원'];
  var MEMBER_STATUSES = CFG.memberStatuses || ['대기중', '작업중', '완료'];
  var TASK_STATUSES = CFG.taskStatuses || ['대기', '진행중', '완료'];
  var PRIORITY_RANK = { '높음': 0, '보통': 1, '낮음': 2 };
  var NOTE_COLORS = ['#fffbeb', '#fef2f2', '#eff6ff', '#ecfdf5', '#f5f3ff'];
  var AVATAR_PALETTE = [
    ['#eef2ff', '#4338ca'], ['#ecfdf5', '#047857'], ['#fffbeb', '#b45309'],
    ['#fdf2f8', '#be185d'], ['#eff6ff', '#1d4ed8'], ['#f5f3ff', '#6d28d9']
  ];

  var state = {
    items: {},
    conn: { state: 'connecting' },
    presence: {},
    me: null,
    editingResult: null,
    noteColor: NOTE_COLORS[0],
    mentionOpen: false,
    mentionIndex: 0,
    confirmDelete: null
  };

  /* ─────────────────────────── 도우미 ─────────────────────────── */

  function $(id) { return document.getElementById(id); }
  function all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function avatarFor(name) {
    var n = String(name || '?');
    var code = 0;
    for (var i = 0; i < n.length; i++) code = (code + n.charCodeAt(i)) % AVATAR_PALETTE.length;
    var pair = AVATAR_PALETTE[code];
    return { bg: pair[0], fg: pair[1], initial: n.slice(0, 1) };
  }

  function timeLabel(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    var today = new Date();
    if (d.toDateString() === today.toDateString()) return hh + ':' + mm;
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hh + ':' + mm;
  }

  function toast(text, kind) {
    var el = document.createElement('div');
    el.className = 'toast' + (kind === 'error' ? ' is-error' : '');
    el.textContent = text;
    $('toastWrap').appendChild(el);
    setTimeout(function () { el.remove(); }, kind === 'error' ? 4200 : 2400);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }

  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  function inviteUrl() {
    return location.origin + location.pathname + '?room=' + room;
  }

  function list(kind) {
    return Object.keys(state.items)
      .map(function (id) { return state.items[id]; })
      .filter(function (it) { return it && (it.kind === kind || (!it.kind && kind === 'item')); });
  }

  function memberNames() {
    var names = KNOWN.slice();
    list('member').forEach(function (m) {
      if (m.name && names.indexOf(m.name) === -1) names.push(m.name);
    });
    return names;
  }

  function myId() {
    return state.me ? state.me.id : null;
  }

  function isOnline(clientId) {
    if (state.presence && state.presence[clientId]) return true;
    if (state.me && state.me.clientId === clientId) return true;
    return false;
  }

  /* ─────────────────────────── 연결/상단 바 ─────────────────────────── */

  function renderConn() {
    var badge = $('connBadge');
    var c = state.conn || {};
    var label = '연결 중…';
    var st = 'connecting';
    if (c.state === 'local') { label = '로컬 모드'; st = 'local'; }
    else if (c.state === 'error') { label = '연결 오류'; st = 'error'; }
    else if (c.state === 'polling') { label = '폴링 모드'; st = 'polling'; }
    else if (c.state === 'connected') {
      if (c.realtime) { label = '실시간 연결됨'; st = 'connected'; }
      else { label = '연결 중…'; st = 'connecting'; }
    }
    badge.dataset.state = st;
    $('connText').textContent = label;
    var liveTag = $('chatLive');
    if (liveTag) {
      liveTag.textContent = c.realtime ? '실시간' : (c.state === 'local' ? '로컬' : '15초 갱신');
    }
  }

  function renderRoom() {
    $('roomCode').textContent = room;
    $('footRoom').textContent = room;
    if ($('roomModal').hidden) $('roomInput').value = room;
    $('inviteInput').value = inviteUrl();
    $('helpUrl').textContent = (location.origin + location.pathname).replace(/^https?:\/\/[^/]+/, '') + '?room=' + room;
    document.title = 'Pickle HQ · ' + room;
  }

  function renderMe() {
    var me = state.me;
    if (me && me.name) {
      var av = avatarFor(me.name);
      $('meAvatar').textContent = av.initial;
      $('meAvatar').style.background = av.bg;
      $('meAvatar').style.color = av.fg;
      $('meName').textContent = me.name;
      $('meRole').textContent = me.role + ' · ' + me.status;
      $('meChip').dataset.state = 'on';
    } else {
      $('meAvatar').textContent = '?';
      $('meName').textContent = '미등록';
      $('meRole').textContent = '입장하기';
    }
  }

  /* ─────────────────────────── 멤버 ─────────────────────────── */

  function renderMembers() {
    var ul = $('memberList');
    var members = list('member').sort(function (a, b) {
      var ao = isOnline(a.clientId) ? 0 : 1;
      var bo = isOnline(b.clientId) ? 0 : 1;
      if (ao !== bo) return ao - bo;
      return String(a.name || '').localeCompare(String(b.name || ''), 'ko');
    });
    var onlineCount = members.filter(function (m) { return isOnline(m.clientId); }).length;

    ul.innerHTML = members.map(function (m) {
      var av = avatarFor(m.name);
      var online = isOnline(m.clientId);
      var mine = state.me && m.clientId === state.me.clientId;
      var statusCls = m.status === '작업중' ? 'status-work' : (m.status === '완료' ? 'status-done' : 'status-wait');
      return '' +
        '<li class="member' + (online ? ' is-online' : '') + (mine ? ' is-me' : '') + '" data-testid="member-card" data-client="' + esc(m.clientId) + '">' +
          '<span class="member-avatar">' +
            '<span class="avatar avatar-sm" style="background:' + av.bg + ';color:' + av.fg + '">' + esc(av.initial) + '</span>' +
            '<span class="online-dot" title="' + (online ? '접속 중' : '오프라인') + '"></span>' +
          '</span>' +
          '<span class="member-body">' +
            '<span class="member-name">' + esc(m.name) + (mine ? '<span class="you">나</span>' : '') + '</span>' +
            '<span class="member-sub">' +
              '<span class="role-tag' + (m.role === '대장' ? ' role-lead' : '') + '">' + esc(m.role || '지원') + '</span>' +
              '<span class="status-pill ' + statusCls + '">' + esc(m.status || '대기중') + '</span>' +
            '</span>' +
          '</span>' +
          (mine ? '<button class="member-edit" type="button" data-act="edit-me" aria-label="내 정보 수정">수정</button>' : '') +
        '</li>';
    }).join('');

    $('memberEmpty').hidden = members.length > 0;
    $('statOnline').textContent = String(onlineCount || members.length);
  }

  /* ─────────────────────────── 작업 보드 ─────────────────────────── */

  function taskCard(t) {
    var priority = PRIORITY_RANK[t.priority] === undefined ? '보통' : t.priority;
    var status = TASK_STATUSES.indexOf(t.status) === -1 ? '대기' : t.status;
    var seg = TASK_STATUSES.map(function (s) {
      return '<button type="button" data-act="status" data-status="' + esc(s) + '"' +
        (s === status ? ' class="is-on" aria-pressed="true"' : ' aria-pressed="false"') + '>' + esc(s) + '</button>';
    }).join('');

    var resultHtml = '';
    if (t.result || t.link) {
      resultHtml += '<div class="task-result" data-testid="task-result">' +
        '<b>결과 메모</b>' +
        (t.result ? '<div>' + esc(t.result) + '</div>' : '') +
        (t.link ? '<div><a href="' + esc(t.link) + '" target="_blank" rel="noopener noreferrer">' + esc(t.link) + '</a></div>' : '') +
        '</div>';
    }
    if (state.editingResult === t.id) {
      resultHtml += '<div class="task-result-form" data-testid="task-result-form">' +
        '<textarea rows="2" maxlength="500" data-field="result" placeholder="결과 메모">' + esc(t.result || '') + '</textarea>' +
        '<input type="text" maxlength="300" data-field="link" placeholder="링크 (선택)" value="' + esc(t.link || '') + '">' +
        '<div class="form-actions">' +
          '<button class="btn btn-ghost btn-xs" type="button" data-act="result-cancel">취소</button>' +
          '<button class="btn btn-primary btn-xs" type="button" data-act="result-save">저장</button>' +
        '</div>' +
      '</div>';
    }

    return '' +
      '<article class="task-card" data-testid="task-card" data-id="' + esc(t.id) + '">' +
        '<div class="task-top">' +
          '<span class="prio prio-' + esc(priority) + '">' + esc(priority) + '</span>' +
          '<button class="task-del" type="button" data-act="delete" data-testid="task-delete" title="삭제">' +
            (state.confirmDelete === t.id ? '삭제?' : '✕') +
          '</button>' +
        '</div>' +
        '<h4 class="task-title">' + esc(t.title) + '</h4>' +
        (t.detail ? '<p class="task-detail">' + esc(t.detail) + '</p>' : '') +
        '<div class="task-meta">' +
          (t.assignee ? '<span class="assignee">' + esc(t.assignee) + '</span>' : '<span>담당 미정</span>') +
          (t.createdBy ? '<span>' + esc(t.createdBy) + ' 등록</span>' : '') +
        '</div>' +
        '<div class="status-seg" data-testid="task-status-seg">' + seg + '</div>' +
        resultHtml +
        (state.editingResult === t.id ? '' :
          '<button class="link-btn" type="button" data-act="result-open">' + (t.result || t.link ? '결과 수정' : '결과 메모') + '</button>') +
      '</article>';
  }

  function renderTasks() {
    // 결과 메모를 쓰는 중에 다른 피클의 소식으로 다시 그려져도 입력값을 잃지 않게 합니다.
    var draft = null;
    var openForm = document.querySelector('.task-result-form');
    if (openForm && state.editingResult) {
      var active = document.activeElement;
      draft = {
        result: openForm.querySelector('[data-field="result"]').value,
        link: openForm.querySelector('[data-field="link"]').value,
        field: active && active.dataset ? active.dataset.field : null
      };
    }

    var tasks = list('task');
    var groups = { '대기': [], '진행중': [], '완료': [] };
    tasks.forEach(function (t) {
      var s = TASK_STATUSES.indexOf(t.status) === -1 ? '대기' : t.status;
      groups[s].push(t);
    });
    Object.keys(groups).forEach(function (s) {
      groups[s].sort(function (a, b) {
        var pa = PRIORITY_RANK[a.priority]; var pb = PRIORITY_RANK[b.priority];
        pa = pa === undefined ? 1 : pa; pb = pb === undefined ? 1 : pb;
        if (pa !== pb) return pa - pb;
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      });
    });

    var map = { '대기': 'listTodo', '진행중': 'listDoing', '완료': 'listDone' };
    var counts = { '대기': 'countTodo', '진행중': 'countDoing', '완료': 'countDone' };
    Object.keys(map).forEach(function (s) {
      $(map[s]).innerHTML = groups[s].map(taskCard).join('');
      $(counts[s]).textContent = String(groups[s].length);
    });

    if (draft) {
      var form = document.querySelector('[data-testid="task-result-form"]');
      if (form) {
        form.querySelector('[data-field="result"]').value = draft.result;
        form.querySelector('[data-field="link"]').value = draft.link;
        if (draft.field) {
          var target = form.querySelector('[data-field="' + draft.field + '"]');
          if (target) {
            target.focus();
            try { target.setSelectionRange(target.value.length, target.value.length); } catch (e) { /* noop */ }
          }
        }
      }
    }

    $('statTodo').textContent = String(groups['대기'].length);
    $('statDoing').textContent = String(groups['진행중'].length);
    $('statDone').textContent = String(groups['완료'].length);
    $('taskEmpty').hidden = tasks.length > 0;
  }

  /* ─────────────────────────── 포스트잇 ─────────────────────────── */

  function renderNotes() {
    var notes = list('note').sort(function (a, b) {
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
    $('noteList').innerHTML = notes.map(function (n) {
      return '' +
        '<div class="note" data-testid="note-card" data-id="' + esc(n.id) + '" style="--note:' + esc(n.color || NOTE_COLORS[0]) + '">' +
          '<p class="note-text">' + esc(n.text) + '</p>' +
          '<div class="note-foot">' +
            '<span>' + esc(n.author || '익명') + '</span>' +
            '<button class="note-del" type="button" data-act="delete" data-testid="note-delete">' +
              (state.confirmDelete === n.id ? '삭제?' : '✕') +
            '</button>' +
          '</div>' +
        '</div>';
    }).join('');
    $('noteEmpty').hidden = notes.length > 0;
  }

  function renderSwatches() {
    $('noteSwatches').innerHTML = NOTE_COLORS.map(function (c) {
      return '<button class="swatch" type="button" role="radio" aria-checked="' + (c === state.noteColor) + '"' +
        ' data-color="' + c + '" style="background:' + c + '" aria-label="메모 색 ' + c + '"></button>';
    }).join('');
  }

  /* ─────────────────────────── 채팅 ─────────────────────────── */

  function mentionNames() { return memberNames(); }

  function decorate(text) {
    var safe = esc(text);
    var names = mentionNames().map(escRe).join('|');
    if (!names) return safe;
    return safe.replace(new RegExp('@(' + names + ')', 'g'), '<mark class="mention">@$1</mark>');
  }

  function renderChat() {
    var msgs = list('chat').sort(function (a, b) {
      return String(a.createdAt || a.updatedAt || '').localeCompare(String(b.createdAt || b.updatedAt || ''));
    });
    var box = $('chatList');
    var nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;

    if (!msgs.length) {
      box.innerHTML = '<p class="chat-empty">아직 대화가 없어요.<br>@' + esc(KNOWN[0] || '뚠뚠') + ' 처럼 불러 보세요.</p>';
    } else {
      box.innerHTML = msgs.map(function (m) {
        var av = avatarFor(m.name);
        var mine = state.me && m.name === state.me.name;
        var mentions = Array.isArray(m.mentions) ? m.mentions : [];
        var highlighted = !!(state.me && mentions.indexOf(state.me.name) !== -1);
        return '' +
          '<div class="msg' + (highlighted ? ' is-mention' : '') + '" data-testid="chat-message" data-id="' + esc(m.id) + '">' +
            '<span class="avatar avatar-sm" style="background:' + av.bg + ';color:' + av.fg + '">' + esc(av.initial) + '</span>' +
            '<div class="msg-body">' +
              '<div class="msg-head"><b>' + esc(m.name || '익명') + '</b>' +
                (m.role ? '<span class="role-tag">' + esc(m.role) + '</span>' : '') +
                (mine ? '<span class="you">나</span>' : '') +
                '<time>' + esc(timeLabel(m.createdAt || m.updatedAt)) + '</time>' +
              '</div>' +
              '<p class="msg-text">' + decorate(m.text) + '</p>' +
            '</div>' +
          '</div>';
      }).join('');
      if (nearBottom) box.scrollTop = box.scrollHeight;
    }
  }

  function renderMentionBar() {
    var names = mentionNames();
    $('mentionBar').innerHTML = names.map(function (n) {
      return '<button class="mention-chip" type="button" data-mention="' + esc(n) + '" data-testid="mention-chip-' + esc(n) + '">@' + esc(n) + '</button>';
    }).join('');
    $('assigneeList').innerHTML = names.map(function (n) { return '<option value="@' + esc(n) + '"></option>'; }).join('');
    $('pickleNames').innerHTML = names.map(function (n) { return '<option value="' + esc(n) + '"></option>'; }).join('');
  }

  function insertMention(name) {
    var ta = $('chatInput');
    var start = ta.selectionStart || 0;
    var value = ta.value || '';
    var before = value.slice(0, start);
    var after = value.slice(ta.selectionEnd || start);
    var replaced = before.replace(/@([^\s@]*)$/, '@' + name + ' ');
    if (replaced === before) replaced = before + '@' + name + ' ';
    ta.value = replaced + after;
    var caret = replaced.length;
    ta.focus();
    ta.setSelectionRange(caret, caret);
    closeMentionPop();
  }

  function mentionQuery() {
    var ta = $('chatInput');
    var start = ta.selectionStart || 0;
    var before = (ta.value || '').slice(0, start);
    var m = before.match(/@([^\s@]*)$/);
    if (!m) return null;
    return m[1];
  }

  function openMentionPop(q) {
    var names = mentionNames().filter(function (n) {
      if (!q) return true;
      return n.toLowerCase().indexOf(String(q).toLowerCase()) !== -1;
    });
    if (!names.length) { closeMentionPop(); return; }
    state.mentionOpen = true;
    if (state.mentionIndex >= names.length) state.mentionIndex = 0;
    var pop = $('mentionPop');
    pop.hidden = false;
    pop.innerHTML = names.map(function (n, i) {
      var av = avatarFor(n);
      return '<button type="button" data-name="' + esc(n) + '" class="' + (i === state.mentionIndex ? 'is-active' : '') + '">' +
        '<span class="avatar avatar-sm" style="width:22px;height:22px;font-size:10px;background:' + av.bg + ';color:' + av.fg + '">' + esc(av.initial) + '</span>' +
        '<span>' + esc(n) + '</span><span class="mp-sub">멘션</span></button>';
    }).join('');
  }

  function closeMentionPop() {
    state.mentionOpen = false;
    state.mentionIndex = 0;
    var pop = $('mentionPop');
    pop.hidden = true;
    pop.innerHTML = '';
  }

  function sendChat(e) {
    if (e) e.preventDefault();
    var ta = $('chatInput');
    var text = (ta.value || '').trim();
    if (!text) return;
    var mentions = [];
    var names = mentionNames();
    names.forEach(function (n) {
      if (text.indexOf('@' + n) !== -1) mentions.push(n);
    });
    var msg = {
      id: window.PickleHQStore.uid('chat'),
      kind: 'chat',
      name: state.me ? state.me.name : '익명',
      role: state.me ? state.me.role : '',
      clientId: state.me ? state.me.clientId : '',
      text: text,
      mentions: mentions,
      createdAt: new Date().toISOString()
    };
    ta.value = '';
    closeMentionPop();
    store.put(msg).catch(function (err) {
      toast('메시지를 올리지 못했어요: ' + (err.message || err), 'error');
    });
  }

  /* ─────────────────────────── 전체 렌더 ─────────────────────────── */

  function renderAll() {
    renderConn();
    renderRoom();
    renderMe();
    renderMembers();
    renderTasks();
    renderNotes();
    renderChat();
    renderMentionBar();
  }

  /* ─────────────────────────── 멤버 모달 ─────────────────────────── */

  var draft = { role: ROLES[0], status: MEMBER_STATUSES[0] };

  function buildSeg(container, options, value, onPick) {
    container.innerHTML = options.map(function (o) {
      return '<button type="button" role="radio" aria-checked="' + (o === value) + '" data-value="' + esc(o) + '">' + esc(o) + '</button>';
    }).join('');
    container.onclick = function (ev) {
      var btn = ev.target.closest('button[data-value]');
      if (!btn) return;
      var v = btn.dataset.value;
      all('button', container).forEach(function (b) {
        b.setAttribute('aria-checked', String(b === btn));
      });
      onPick(v);
    };
  }

  function openMemberModal() {
    if (state.me) {
      draft.role = state.me.role;
      draft.status = state.me.status;
      $('memberName').value = state.me.name;
    } else {
      draft.role = ROLES[0];
      draft.status = MEMBER_STATUSES[0];
    }
    buildSeg($('memberRole'), ROLES, draft.role, function (v) { draft.role = v; });
    buildSeg($('memberStatus'), MEMBER_STATUSES, draft.status, function (v) { draft.status = v; });
    $('memberModalTitle').textContent = state.me ? '내 정보 수정' : '피클 등록';
    openModal('memberModal');
    setTimeout(function () { $('memberName').focus(); }, 40);
  }

  function saveMember(e) {
    if (e) e.preventDefault();
    var name = ($('memberName').value || '').trim();
    if (!name) { $('memberName').focus(); return; }
    var clientId = clientIdOf();
    state.me = {
      id: 'm-' + clientId,
      kind: 'member',
      clientId: clientId,
      name: name,
      role: draft.role,
      status: draft.status
    };
    localStorage.setItem(meKey(), JSON.stringify(state.me));
    closeModal('memberModal');
    renderMe();
    renderMembers();
    renderMentionBar();
    store.track({ clientId: clientId, name: name, role: draft.role });
    store.put(state.me).then(function () {
      toast(name + ' 님으로 등록했어요.');
    }).catch(function (err) {
      toast('등록을 저장하지 못했어요: ' + (err.message || err), 'error');
    });
  }

  /* ─────────────────────────── 모달 공통 ─────────────────────────── */

  function openModal(id) {
    $(id).hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closeModal(id) {
    $(id).hidden = true;
    if (!all('.modal').some(function (m) { return !m.hidden; })) {
      document.body.style.overflow = '';
    }
  }

  /* ─────────────────────────── 초기화 ─────────────────────────── */

  var store = null;

  function clientIdOf() {
    var key = 'pickle-hq:client';
    var id = '';
    try { id = localStorage.getItem(key) || ''; } catch (e) { id = ''; }
    if (!id) {
      id = Math.random().toString(36).slice(2, 10);
      try { localStorage.setItem(key, id); } catch (e) { /* noop */ }
    }
    return id;
  }

  function meKey() { return 'pickle-hq:me:' + room; }

  function loadMe() {
    try {
      var raw = localStorage.getItem(meKey());
      if (!raw) return null;
      var me = JSON.parse(raw);
      if (!me || !me.name) return null;
      me.id = 'm-' + clientIdOf();
      me.clientId = clientIdOf();
      me.kind = 'member';
      return me;
    } catch (e) { return null; }
  }

  function onItems(map) {
    state.items = map || {};
    renderAll();
  }

  function onStatus(s) {
    state.conn = s || {};
    renderConn();
    if (s && s.state === 'error' && s.message) {
      // 한 번만 알려 줍니다.
      if (!state.connNotified) {
        state.connNotified = true;
        toast('연결에 문제가 있어요. 상단 배지를 눌러 확인해 주세요.', 'error');
      }
    }
  }

  function onPresence(map) {
    state.presence = map || {};
    renderMembers();
  }

  function bindEvents() {
    // 상단 바
    $('roomBtn').addEventListener('click', function () {
      $('roomInput').value = room;
      $('inviteInput').value = inviteUrl();
      openModal('roomModal');
    });
    $('copyInviteBtn').addEventListener('click', copyInvite);
    $('inviteCopy2').addEventListener('click', copyInvite);
    $('helpBtn').addEventListener('click', function () { openModal('helpModal'); });
    $('connBadge').addEventListener('click', function () {
      var c = state.conn || {};
      var msg = c.message || (c.realtime ? 'Supabase Realtime 채널에 붙어 있어요.' : 'Supabase 와 연결 중이에요.');
      if (c.detail) msg += ' (' + c.detail + ')';
      toast(c.state === 'error' ? msg : msg);
    });
    $('meChip').addEventListener('click', openMemberModal);
    $('editMeBtn').addEventListener('click', openMemberModal);

    // 방 설정
    $('roomSave').addEventListener('click', function () {
      var code = window.PickleHQStore.sanitizeRoom($('roomInput').value);
      if (!code) { toast('방 코드를 확인해 주세요.', 'error'); return; }
      location.href = location.pathname + '?room=' + code + (LOCAL ? '&local=1' : '');
    });
    $('newRoomBtn').addEventListener('click', function () {
      var words = ['hq', 'team', 'desk', 'ops', 'shift', 'brief'];
      var code = words[Math.floor(Math.random() * words.length)] + '-' + Math.random().toString(36).slice(2, 6);
      $('roomInput').value = code;
    });

    // 멤버
    $('memberForm').addEventListener('submit', saveMember);

    // 작업
    $('taskNewBtn').addEventListener('click', function () {
      var form = $('taskForm');
      form.hidden = !form.hidden;
      if (!form.hidden) {
        if (!$('taskAssignee').value) $('taskAssignee').value = '@' + (KNOWN[1] || KNOWN[0] || '');
        $('taskTitle').focus();
      }
    });
    $('taskCancel').addEventListener('click', function () {
      $('taskForm').hidden = true;
    });
    $('taskForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var title = ($('taskTitle').value || '').trim();
      if (!title) return;
      var assignee = ($('taskAssignee').value || '').trim();
      if (assignee && assignee.charAt(0) !== '@') assignee = '@' + assignee;
      var task = {
        id: window.PickleHQStore.uid('task'),
        kind: 'task',
        title: title,
        assignee: assignee,
        detail: ($('taskDetail').value || '').trim(),
        priority: $('taskPriority').value || '보통',
        status: '대기',
        result: '',
        link: '',
        createdBy: state.me ? state.me.name : '대장',
        createdAt: new Date().toISOString()
      };
      $('taskForm').reset();
      $('taskForm').hidden = true;
      store.put(task).then(function () {
        toast('일감을 등록했어요.');
      }).catch(function (err) {
        toast('일감을 저장하지 못했어요: ' + (err.message || err), 'error');
      });
    });

    document.addEventListener('click', function (ev) {
      var card = ev.target.closest('.task-card');
      var note = ev.target.closest('.note');
      var act = ev.target.closest('[data-act]');
      if (!act) {
        if (!ev.target.closest('.member-edit')) return;
      }
      var actName = act ? act.dataset.act : null;

      if (actName === 'edit-me') { openMemberModal(); return; }

      if (card && actName) {
        var id = card.dataset.id;
        var item = state.items[id];
        if (!item) return;
        if (actName === 'status') {
          var next = Object.assign({}, item, { status: act.dataset.status, updatedAt: new Date().toISOString() });
          store.put(next).catch(function (err) {
            toast('상태를 바꾸지 못했어요: ' + (err.message || err), 'error');
          });
          return;
        }
        if (actName === 'result-open') { state.editingResult = id; renderTasks(); return; }
        if (actName === 'result-cancel') { state.editingResult = null; renderTasks(); return; }
        if (actName === 'result-save') {
          var form = act.closest('.task-result-form');
          var result = (form.querySelector('[data-field="result"]').value || '').trim();
          var link = (form.querySelector('[data-field="link"]').value || '').trim();
          if (link && !/^https?:\/\//i.test(link)) link = 'https://' + link;
          var updated = Object.assign({}, item, { result: result, link: link, updatedAt: new Date().toISOString() });
          state.editingResult = null;
          store.put(updated).then(function () {
            toast('결과를 기록했어요.');
          }).catch(function (err) {
            toast('결과를 저장하지 못했어요: ' + (err.message || err), 'error');
          });
          renderTasks();
          return;
        }
        if (actName === 'delete') {
          if (state.confirmDelete !== id) {
            state.confirmDelete = id;
            renderTasks();
            setTimeout(function () {
              if (state.confirmDelete === id) { state.confirmDelete = null; renderTasks(); }
            }, 3000);
            return;
          }
          state.confirmDelete = null;
          store.remove(id).then(function () {
            toast('일감을 삭제했어요.');
          }).catch(function (err) {
            toast('삭제하지 못했어요: ' + (err.message || err), 'error');
          });
          return;
        }
      }

      if (note && actName === 'delete') {
        var nid = note.dataset.id;
        if (state.confirmDelete !== nid) {
          state.confirmDelete = nid;
          renderNotes();
          setTimeout(function () {
            if (state.confirmDelete === nid) { state.confirmDelete = null; renderNotes(); }
          }, 3000);
          return;
        }
        state.confirmDelete = null;
        store.remove(nid).then(function () {
          toast('포스트잇을 지웠어요.');
        }).catch(function (err) {
          toast('삭제하지 못했어요: ' + (err.message || err), 'error');
        });
      }
    });

    // 포스트잇
    $('noteNewBtn').addEventListener('click', function () {
      var form = $('noteForm');
      form.hidden = !form.hidden;
      if (!form.hidden) {
        renderSwatches();
        $('noteText').focus();
      }
    });
    $('noteSwatches').addEventListener('click', function (ev) {
      var b = ev.target.closest('.swatch');
      if (!b) return;
      state.noteColor = b.dataset.color;
      renderSwatches();
    });
    $('noteForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var text = ($('noteText').value || '').trim();
      if (!text) return;
      var note = {
        id: window.PickleHQStore.uid('note'),
        kind: 'note',
        text: text,
        author: state.me ? state.me.name : '익명',
        color: state.noteColor,
        createdAt: new Date().toISOString()
      };
      $('noteText').value = '';
      $('noteForm').hidden = true;
      store.put(note).catch(function (err) {
        toast('메모를 붙이지 못했어요: ' + (err.message || err), 'error');
      });
    });

    // 채팅
    $('mentionBar').addEventListener('click', function (ev) {
      var chip = ev.target.closest('[data-mention]');
      if (!chip) return;
      insertMention(chip.dataset.mention);
    });
    $('chatForm').addEventListener('submit', function (e) {
      e.preventDefault();
      if (state.mentionOpen) {
        var active = $('mentionPop').querySelector('button.is-active') || $('mentionPop').querySelector('button');
        if (active) { insertMention(active.dataset.name); return; }
      }
      sendChat(e);
    });
    $('chatInput').addEventListener('input', function () {
      var q = mentionQuery();
      if (q === null) { closeMentionPop(); return; }
      state.mentionIndex = 0;
      openMentionPop(q);
    });
    $('chatInput').addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        if (state.mentionOpen) {
          var active = $('mentionPop').querySelector('button.is-active');
          if (active) { insertMention(active.dataset.name); return; }
        }
        sendChat();
        return;
      }
      if (!state.mentionOpen) return;
      var btns = all('button', $('mentionPop'));
      if (!btns.length) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        state.mentionIndex = (state.mentionIndex + (ev.key === 'ArrowDown' ? 1 : btns.length - 1)) % btns.length;
        btns.forEach(function (b, i) { b.classList.toggle('is-active', i === state.mentionIndex); });
      } else if (ev.key === 'Escape') {
        closeMentionPop();
      }
    });
    $('mentionPop').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-name]');
      if (b) insertMention(b.dataset.name);
    });

    // 모달 닫기
    all('[data-close]').forEach(function (btn) {
      btn.addEventListener('click', function () { closeModal(btn.dataset.close); });
    });
    all('.modal').forEach(function (m) {
      m.addEventListener('click', function (ev) {
        if (ev.target === m) closeModal(m.id);
      });
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      if (state.mentionOpen) { closeMentionPop(); return; }
      all('.modal').forEach(function (m) { if (!m.hidden) closeModal(m.id); });
    });
  }

  function copyInvite() {
    copyText(inviteUrl()).then(function () {
      toast('초대 링크를 복사했어요: ' + inviteUrl());
    });
  }

  function showKeyGate(message) {
    var gate = $('keyGate');
    if (!gate) return;
    gate.hidden = false;
    var err = $('keyGateError');
    if (err) err.textContent = message || '';
    var hint = $('keyGateRoomHint');
    if (hint) hint.innerHTML = '방 코드: <code>' + esc(room) + '</code>';
    setTimeout(function () {
      var input = $('keyGateInput');
      if (input) { try { input.focus(); } catch (e) { /* noop */ } }
    }, 60);
  }

  function hideKeyGate() {
    var gate = $('keyGate');
    if (gate) gate.hidden = true;
  }

  function startStore() {
    if (!store) {
      store = window.PickleHQStore.create(room, CFG, { local: LOCAL, roomKey: ROOM_KEY });
    }
    store.start({ onItems: onItems, onStatus: onStatus, onPresence: onPresence })
      .then(function () {
        if (state.me) {
          store.track({ clientId: state.me.clientId, name: state.me.name, role: state.me.role });
          store.put(state.me).catch(function () { /* noop */ });
        } else {
          // 첫 입장: 이름·역할·상태를 먼저 정하게 합니다.
          setTimeout(openMemberModal, 350);
        }
      })
      .catch(function () { /* 상태는 배지로 안내 */ });
  }

  function submitKeyGate(ev) {
    if (ev) ev.preventDefault();
    var input = $('keyGateInput');
    var key = input ? input.value.trim() : '';
    var errEl = $('keyGateError');
    if (!key) { if (errEl) errEl.textContent = '방 키를 입력해 주세요.'; return; }
    var btn = $('keyGateSubmit');
    if (btn) { btn.disabled = true; btn.textContent = '확인 중…'; }
    window.PickleHQStore.checkRoomKey(room, CFG, key).then(function (ok) {
      if (btn) { btn.disabled = false; btn.textContent = '확인하고 들어가기'; }
      if (!ok) {
        if (errEl) errEl.textContent = '방 키가 맞지 않아요. 다시 확인해 주세요.';
        return;
      }
      ROOM_KEY = key;
      saveRoomKey(room, key);
      if (input) input.value = '';
      hideKeyGate();
      startStore();
    }).catch(function (err) {
      if (btn) { btn.disabled = false; btn.textContent = '확인하고 들어가기'; }
      if (errEl) errEl.textContent = err && err.message ? err.message : '방 키를 확인하지 못했어요.';
    });
  }

  function createKeyForRoom() {
    var errEl = $('keyGateError');
    if (errEl) errEl.textContent = '';
    var alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    var buf = new Uint8Array(24);
    (window.crypto || window.msCrypto).getRandomValues(buf);
    var key = '';
    for (var i = 0; i < buf.length; i++) key += alphabet.charAt(buf[i] % alphabet.length);
    window.PickleHQStore.registerRoomKey(room, CFG, key).then(function (ok) {
      if (!ok) {
        if (errEl) errEl.textContent = '이 방에는 이미 방 키가 있어요. 방 키를 입력해 주세요.';
        return;
      }
      var box = $('keyGateNewBox');
      var code = $('keyGateNewKey');
      var enter = $('keyGateEnter');
      if (code) code.textContent = key;
      if (enter) enter.dataset.key = key;
      if (box) box.hidden = false;
    }).catch(function (err) {
      if (errEl) errEl.textContent = err && err.message ? err.message : '방 키를 만들지 못했어요.';
    });
  }

  function bindKeyGate() {
    var form = $('keyGateForm');
    if (form) form.addEventListener('submit', submitKeyGate);
    var createBtn = $('keyGateNewRoom');
    if (createBtn) createBtn.addEventListener('click', createKeyForRoom);
    var copyBtn = $('keyGateCopy');
    if (copyBtn) copyBtn.addEventListener('click', function () {
      var code = $('keyGateNewKey');
      copyText(code ? code.textContent || '' : '').then(function () { toast('방 키를 복사했어요.'); });
    });
    var enterBtn = $('keyGateEnter');
    if (enterBtn) enterBtn.addEventListener('click', function () {
      var key = enterBtn.dataset.key || '';
      if (!key) return;
      ROOM_KEY = key;
      saveRoomKey(room, key);
      hideKeyGate();
      startStore();
    });
  }

  function boot() {
    state.me = loadMe();
    bindEvents();
    bindKeyGate();
    renderRoom();
    renderMe();
    renderSwatches();
    renderAll();

    if (!LOCAL && !ROOM_KEY) {
      showKeyGate('');
    } else if (!LOCAL && ROOM_KEY) {
      // 저장된 방 키가 아직(또는 여전히) 맞는지 먼저 확인한다.
      window.PickleHQStore.checkRoomKey(room, CFG, ROOM_KEY).then(function (ok) {
        if (ok) { startStore(); return; }
        clearRoomKey(room);
        ROOM_KEY = '';
        showKeyGate('저장된 방 키가 맞지 않아요. 방 키를 다시 입력해 주세요.');
      }).catch(function () {
        startStore();
      });
    } else {
      startStore();
    }

    // 탭이 다시 보이면 놓친 변경을 한 번 당겨 옵니다.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && store && store.refresh) {
        store.refresh().catch(function () { /* noop */ });
        if (state.me) store.track({ clientId: state.me.clientId, name: state.me.name, role: state.me.role });
      }
    });

    window.addEventListener('beforeunload', function () { if (store) store.stop(); });
  }

  if (params.get('debug') === '1') {
    window.__pickleHQ = { state: state, room: room };
    Object.defineProperty(window.__pickleHQ, 'store', { get: function () { return store; } });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
