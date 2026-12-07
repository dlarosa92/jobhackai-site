import { canonicalEnvironmentName } from './stripe-environment.js';

// Completion notices follow user requested deletions as well as inactivity
// cleanup, so their sending has its own switch instead of following
// INACTIVITY_MODE. Only the exact value 'enabled' sends. Absent, empty or
// 'held' holds. Any other value fails closed as 'invalid': it holds every
// notice exactly like 'held' but the sender reports one failure, the same way
// it reports missing credentials. A typo therefore never sends and never stops
// address redaction or inactivity work (as throwing here would), yet the
// scheduled run is still marked for review until the value is corrected.
export function deletionNoticeSending(env) {
  const value=env.DELETION_NOTICE_SENDING;
  if(value==null || value==='' || value==='held')return 'held';
  return value==='enabled'?'enabled':'invalid';
}

export function deletionWorkerSettings(env) {
  const mode=env.INACTIVITY_MODE ?? 'audit';
  const environment=canonicalEnvironmentName(env);
  const scope=env.INACTIVITY_TEST_UID==null || env.INACTIVITY_TEST_UID===''?null:env.INACTIVITY_TEST_UID;
  if(!['audit','execute'].includes(mode) || !['dev','qa','prod'].includes(environment) ||
      (scope!==null && (typeof scope!=='string'||!scope||scope.length>128||/\s/.test(scope))) ||
      (mode==='execute' && environment!=='prod' && !scope))throw new Error('inactivity_configuration_invalid');
  // Outside production, sending keeps the one disposable account rule that
  // execute mode enforces above: 'enabled' without INACTIVITY_TEST_UID fails
  // closed as 'invalid' instead of throwing, so every notice is held, retention
  // and inactivity work still run, and the run reports one failure for review.
  let noticeSending=deletionNoticeSending(env);
  if(noticeSending==='enabled' && environment!=='prod' && !scope)noticeSending='invalid';
  return {mode,environment,scope,noticeSending};
}
