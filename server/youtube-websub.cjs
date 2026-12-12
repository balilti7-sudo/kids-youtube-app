'use strict';
const {createHmac,timingSafeEqual} = require('node:crypto');
const {SaxesParser} = require('saxes');
const {CHANNEL,VIDEO} = require('./youtube-registry.cjs');
const TOPIC = 'https://www.youtube.com/feeds/videos.xml?channel_id=';
function secretFor(master,channel) {return createHmac('sha256',master).update(channel).digest('hex');}
function validSignature(body,signature,secret) {
  const match=/^(sha1|sha256)=([a-f0-9]+)$/i.exec(signature||'');
  if (!match) return false;
  if (match[2].length !== (match[1].toLowerCase()==='sha1'?40:64)) return false;
  const expected=createHmac(match[1].toLowerCase(),secret).update(body).digest();
  const received=Buffer.from(match[2],'hex');
  return expected.length===received.length && timingSafeEqual(expected,received);
}
function parseNotification(body,channel) {
  if (!Buffer.isBuffer(body)||body.length>262144||!CHANNEL.test(channel)) throw new Error('Invalid notification');
  const xml=body.toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('DTD prohibited');
  const entries=[];let entry=null;let field=null;let depth=0;let entryDepth=0;
  const parser=new SaxesParser({xmlns:true});
  parser.on('opentag',tag=>{
    depth++;
    if(tag.local==='entry'&&tag.uri==='http://www.w3.org/2005/Atom') {
      if(entry)throw new Error('Nested entry');entry={};entryDepth=depth;
    }
    if(entry&&depth===entryDepth+1&&tag.uri==='http://www.youtube.com/xml/schemas/2015'&&['videoId','channelId'].includes(tag.local)) {
      field=tag.local;entry[field]='';
    }
  });
  parser.on('text',text=>{if(field)entry[field]+=text;});
  parser.on('closetag',tag=>{
    if(field&&depth===entryDepth+1)field=null;
    if(entry&&depth===entryDepth&&tag.local==='entry') {
      if(entry.channelId?.trim()!==channel||!VIDEO.test(entry.videoId?.trim()||''))throw new Error('Wrong channel or video');
      entries.push(entry.videoId.trim());entry=null;
      if(entries.length>100)throw new Error('Too many entries');
    }
    depth--;
  });
  parser.write(xml).close();
  return [...new Set(entries)];
}
// Keep the legacy startup registration API without exposing an ingestion route.
function registerYoutubeWebSub() {}
module.exports={TOPIC,secretFor,validSignature,parseNotification,registerYoutubeWebSub};
