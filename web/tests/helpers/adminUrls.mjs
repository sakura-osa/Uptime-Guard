/** Shared by adminNav.test.mjs and prepaint.test.mjs: every admin.html URL form and the state it resolves to. */
export const state = (section, tab, view = null, params = {}) => ({ section, tab, view, params });

export const RESOLVE_TABLE = [
  // canonical
  ['?section=settings&tab=general', state('settings', 'general')],
  ['?section=settings&tab=monitoring', state('settings', 'monitoring')],
  ['?section=settings&tab=alerting', state('settings', 'alerting')],
  ['?section=settings&tab=time-windows', state('settings', 'time-windows')],
  ['?section=administration&tab=targets', state('administration', 'targets')],
  ['?section=administration&tab=groups', state('administration', 'groups')],
  ['?section=administration&tab=notifications', state('administration', 'notifications', 'setup')],
  ['?section=administration&tab=notifications&view=history', state('administration', 'notifications', 'history')],
  ['?section=administration&tab=data', state('administration', 'data', 'overview')],
  ['?section=administration&tab=data&view=backups', state('administration', 'data', 'backups')],
  ['?section=administration&tab=data&view=seed', state('administration', 'data', 'seed')],
  ['?section=administration&tab=data&view=policy', state('administration', 'data', 'policy')],
  ['?section=administration&tab=data&view=operations', state('administration', 'data', 'operations')],
  // section only -> section default
  ['?section=settings', state('settings', 'general')],
  ['?section=administration', state('administration', 'targets')],
  // legacy URLs (design 10.3)
  ['', state('administration', 'targets')],
  ['?tab=entities', state('administration', 'targets')],
  ['?tab=groups', state('administration', 'groups')],
  ['?tab=notifications', state('administration', 'notifications', 'setup')],
  ['?tab=events', state('administration', 'notifications', 'history')],
  ['?tab=settings', state('settings', 'general')],
  ['?tab=data', state('administration', 'data', 'overview')],
  ['?tab=data&view=retention', state('administration', 'data', 'policy')],
  ['?section=administration&tab=data&view=retention', state('administration', 'data', 'policy')],
  // new vocabulary without a section is accepted when unique
  ['?tab=time-windows', state('settings', 'time-windows')],
  ['?tab=targets', state('administration', 'targets')],
  // invalid values fall back
  ['?section=settings&tab=bogus', state('settings', 'general')],
  ['?section=settings&tab=targets', state('settings', 'general')],
  ['?section=administration&tab=general', state('administration', 'targets')],
  ['?section=administration&tab=data&view=bogus', state('administration', 'data', 'overview')],
  ['?section=administration&tab=notifications&view=bogus', state('administration', 'notifications', 'setup')],
  ['?section=nope&tab=nope', state('administration', 'targets')],
  ['?tab=__proto__', state('administration', 'targets')],
  // a view means nothing on a tab without views
  ['?section=administration&tab=groups&view=history', state('administration', 'groups')],
];
