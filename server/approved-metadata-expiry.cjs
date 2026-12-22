'use strict';
// No scheduled reads, metadata rewrites or expiry deletes.
module.exports={maintainApprovedMetadata:async()=>({expired:0,checked:0}),scheduleApprovedMaintenance:()=>()=>{}};
