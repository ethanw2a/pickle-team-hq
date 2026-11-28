/*!
 * Pickle HQ — 피클 합동 작업실 · 설정
 *
 * Supabase 프로젝트는 기존 합동 비서실과 같은 것을 쓰되,
 * room 값만 "hq-main" 으로 따로 씁니다. (기존 방과 데이터가 완전히 분리됩니다)
 */
window.PICKLE_HQ_CONFIG = {
  appName: 'Pickle HQ',
  table: 'pickle_items',

  supabase: {
    url: 'https://uvynuojxjnsyzslitkwr.supabase.co',
    anonKey: 'sb_publishable_Jca6WSivyo-AvoKC9o-qsg_uavp7KdW'
  },

  /* 주소에 ?room=... 이 없을 때 열리는 기본 방 코드 */
  defaultRoom: 'hq-main',

  /* 방에서 함께 쓰는 이름 후보 (멘션 칩 · 담당자 선택에 쓰임) */
  knownPickles: ['뚠뚠', '카카'],

  roles: ['대장', '실행', '지원'],
  memberStatuses: ['대기중', '작업중', '완료'],
  taskStatuses: ['대기', '진행중', '완료'],
  priorities: ['높음', '보통', '낮음']
};
