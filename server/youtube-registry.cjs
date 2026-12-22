'use strict';
const CHANNEL = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO = /^[A-Za-z0-9_-]{11}$/;
function check(result) { if (result.error) throw new Error('Catalog storage unavailable'); return result.data; }
function channelForPlaylist(id) {
  if (/^UU[A-Za-z0-9_-]{22}$/.test(id)) return 'UC' + id.slice(2);
  if (/^UUSH[A-Za-z0-9_-]{22}$/.test(id)) return 'UC' + id.slice(4);
  return null;
}
function isVisible(item) {
  const privacy=item?.status?.privacyStatus;
  return !privacy||privacy==='public';
}
// Compatibility for older callers. Provider pages are never persisted or read from history.
function createRegistry() {
  return {lookup:async()=>null,remember:async()=>{},beginVideoRead:async()=>null};
}
module.exports={createRegistry,channelForPlaylist,CHANNEL,VIDEO,check,isVisible};
