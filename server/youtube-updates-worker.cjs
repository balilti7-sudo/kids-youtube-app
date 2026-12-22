'use strict';
async function runOnce(){return {subscriptions:0,videos:0};}
if(require.main===module)console.info('[catalog-worker] Historical collection retired');
module.exports={runOnce};
