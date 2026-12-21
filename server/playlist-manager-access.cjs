'use strict';
function needsPlaylistManager(request) {
  if (!request) return false;
  if (request.endpoint === 'playlists') return true;
  if (request.endpoint !== 'playlistItems') return false;
  // YouTube virtual uploads and Shorts lists supply regular channel browsing.
  return !/^UU(?:SH)?[\w-]{22}$/.test(request.params.get('playlistId') || '');
}
async function canUsePlaylistRequest({ request, userId, verifyManager }) {
  if (!needsPlaylistManager(request)) return true;
  if (!userId) return false;
  try { return await verifyManager(userId) === true; } catch { return false; }
}
module.exports = { needsPlaylistManager, canUsePlaylistRequest };
