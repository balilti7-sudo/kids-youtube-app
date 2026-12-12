'use strict';
// No persistent search or response cache. Quota counters remain shared.
// catalog_finish only updates matching leases, and records quota exhaustion
// separately. A null key cannot match a lease and sends no content to SQL.
function onDemandStore(rpc) {
  return {
    claim: async () => ({acquired:true, payload:null}),
    takeBudget: bucket => rpc('catalog_take_budget', {p_bucket:bucket}),
    async finish(_key, owner, _payload, bucket, quota) {
      if (quota) await rpc('catalog_finish', {
        p_key:null,p_owner:owner,p_payload:null,p_bucket:bucket,p_quota_error:true
      });
    }
  };
}
module.exports={onDemandStore};
