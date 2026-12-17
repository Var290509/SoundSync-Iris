'use strict';
(()=>{
const $=id=>document.getElementById(id),root=$('snd-wave'),unit=$('app')
const api=window.soundSync, android=!!window.IrisBridge, web=!!window.browserAudio
const phone=android||web
const release=api?.version||'2.0.3'
const tones={'Gold & violet':'#49266e','Aubergine':'#412047','Iris':'#6040a7','Ink blue':'#233e62'}
const lightInks={'Gold & violet':'#bf9af2','Aubergine':'#dfa5cd','Iris':'#b2a5ff','Ink blue':'#a6c3eb'}
const settings={tone:'Iris',dark:true,adaptive:true,direct:false,voiceProcessing:true,roomName:android?'Phone audio':'Studio PC',deviceName:android?'Android':web?'Browser':'Windows',qualityId:'auto',sourceMode:android?'internal':'loopback',volume:1,systemGain:1,micGain:1,targetBufferMs:20,syncOffsetMs:0,approval:false,background:android,playClientAudioOnPc:true,motion:!matchMedia('(prefers-reduced-motion: reduce)').matches}
try{Object.assign(settings,JSON.parse(localStorage.iris2||'{}'))}catch{}
const routes={standard:android?'Serveo':'Cloudflare · Serveo backup',lhr:'localhost.run'}
if(!Object.hasOwn(routes,settings.route))settings.route='standard'
const random=()=>Array.from(crypto.getRandomValues(new Uint8Array(12)),v=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[v%32]).join('')
settings.identity ||=random()+random()
const icons=()=>window.lucide?.createIcons({attrs:{width:17,height:17}})
const icon=n=>'<i aria-hidden="true" data-lucide="'+n+'"></i>'
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;")
const btn=(id,name,label,cls='tool')=>'<button id="'+id+'" class="'+cls+'" aria-label="'+esc(label||name)+'">'+(name?icon(name):'')+esc(label)+'</button>'
const opts=(map,val)=>Object.entries(map).map(([v,n])=>'<option value="'+esc(v)+'" '+(val===v?'selected':'')+'>'+esc(n)+'</option>').join('')
const field=(id,label,val,type='text')=>'<label class="field"><span>'+esc(label)+'</span><input id="'+id+'" autocomplete="off" type="'+type+'" value="'+esc(val)+'"></label>'
const choice=(id,label,map)=>'<label class="field"><span>'+esc(label)+'</span><select id="'+id+'">'+opts(map,settings[id])+'</select></label>'
const line=(ic,label,control)=>'<div class="row line"><span class="grp">'+icon(ic)+esc(label)+'</span>'+control+'</div>'
const toggle=(id,ic,label,val=settings[id])=>line(ic,label,'<input id="'+id+'" aria-label="'+esc(label)+'" type="checkbox" '+(val?'checked':'')+'>')
const range=(id,ic,label,value,min,max,u='%')=>'<label class="line"><span class="row"><span class="grp">'+icon(ic)+esc(label)+'</span><output>'+value+u+'</output></span><input aria-label="'+label+'" id="'+id+'" type="range" min="'+min+'" max="'+max+'" value="'+value+'" data-unit="'+u+'"></label>'
const volumes=(id,name)=>range(id,'volume-2',name,Math.round(settings[id]*100),0,150)
const controls=()=>range('syncOffsetMs','sliders-horizontal','Sync offset',settings.syncOffsetMs,-300,300,' ms')+range('targetBufferMs','activity','Jitter buffer',settings.targetBufferMs,5,200,' ms')
let host={clients:[]},client={},devices={},discovered=[],tunnel={},tab=!phone,prev='',pin=random(),entered='',level=0,noticeTimer,lastMeter=0,activeSince=0
const formats={auto:'Automatic',pcm_48k_stereo:'Lossless · PCM 48 kHz',opus:'High · Opus 48 kHz',adpcm_48k_stereo:'Balanced · ADPCM 48 kHz',adpcm_24k_stereo:'Data saver · 24 kHz',adpcm_24k_mono:'Voice · 24 kHz mono'}
const sources=android?{internal:'Internal audio',mic:'Microphone'}:{loopback:'System audio',mic:'Microphone',both:'System + mic'}
const presets={custom:'Custom',5:'Ultra low · 5 ms',10:'Low · 10 ms',20:'Balanced · 20 ms',50:'Stable · 50 ms',90:'Internet · 90 ms'}
const theme=()=>{
 root.style.setProperty('--base',tones[settings.tone]);root.style.setProperty('--lilac',lightInks[settings.tone])
 unit.classList.toggle('night',!!settings.dark)
 $('theme').innerHTML=icon(settings.dark?'sun':'moon')+(settings.dark?'Light':'Dark')
 $('palette').innerHTML='<span class="choice">'+esc(settings.tone)+'</span><div class="swatch">'+Object.entries(tones).map(([n,c])=>'<button aria-pressed="'+(n===settings.tone)+'" data-tone="'+n+'" style="--tone:'+c+'" aria-label="'+n+'"></button>').join('')+'</div>'
 icons()
}
function save(){try{localStorage.iris2=JSON.stringify(settings)}catch{}}
function note(msg){
 if(!msg)return
 $('notice').textContent=String(msg).replace(/^Error invoking remote method '[^']+': (Error: )?/,'')
 $('notice').hidden=false;clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>$('notice').hidden=true,5000)
}
function bridge(action,opts={}){window.IrisBridge.post(JSON.stringify({action,...opts}))}
async function command(action,opts={}){
 if(android)return bridge(action,opts)
 if(web)return window.browserAudio(action,opts)
 const {id,value,op}=opts
 switch(action){
 case 'start':return api.host.start(opts)
 case 'stop':return api.host.stop()
 case 'host':return api.host.updateSettings(opts)
 case 'join':await api.client.connect(opts);return api.client.setOptions(opts)
 case 'disconnect':return api.client.disconnect()
 case 'client':return api.client.setOptions(opts)
 case 'mic':return client.micSending?api.client.stopMic():api.client.startMic(settings.captureDeviceId)
 case 'rescan':return api.client.rescan()
 case 'manage':
  if(op==='kick')return api.host.kickClient(id)
  if(op==='mute')return api.host.setClientControl(id,undefined,value)
  if(op==='gain')return api.host.setClientControl(id,value,undefined)
  return api.host.manage(id,op,value)
 }
}
function meter(m){level=Math.min(1,Math.max(0,m.peak??Math.max(...(m.bars||[0])))*2.5);lastMeter=performance.now()}
function update(data){
 if(data.host){if(!host.running&&data.host.running)tab=true;host=data.host;if(host.roomPin)pin=host.roomPin}
 if(data.client){if(!client.connected&&data.client.connected)tab=false;client=data.client}
 if(data.hosts)discovered=data.hosts
 if(data.tunnel){
   const previous=tunnel
   const ready=android&&data.tunnel.publicUrl&&data.tunnel.publicUrl!==tunnel.publicUrl
   tunnel=data.tunnel;if(ready)note(tunnel.verified?'Anywhere verified. Tap Share room for the link.':'Link unverified. Open Share room for local and internet options.')
   if(!web&&$('dialog').open&&$('code')&&(previous.publicUrl!==tunnel.publicUrl||previous.verified!==tunnel.verified)){
     if(!tunnel.publicUrl)$('dialog').close()
     else share($('code').dataset.local==='true').catch(err)
   }
 }
 if(data.meter)meter(data.meter)
 if(data.error)note(data.error)
 if(data.scan){settings.url=data.scan.replace(/:48103\/?$/,":48102");tab=false;prev='';note('Room scanned. Enter its PIN to listen.')}
 if(data.qr&&$('code')&&(!data.qrFor||$('code').dataset.addr===data.qrFor))$('code').src=data.qr
 if(data.host||data.client||data.hosts||data.tunnel||data.scan)paint()
}
window.irisUpdate=update
function fillRange(r){
 r.style.setProperty('--v',100*(+r.value-r.min)/(r.max-r.min)+'%')
 r.parentElement.querySelector('output').textContent=r.value+r.dataset.unit
}
function list(){
 const el=$('list')
 if(!el)return
 const opened=Array.from(el.querySelectorAll('details[open]'),d=>d.querySelector('button')?.dataset.id)
 if(el.querySelector('input:active'))return
 const rows=tab?(host.clients||[]):discovered
 const html=rows.map(c=>{
  if(!tab)return '<div class="row"><span>'+esc(c.roomName)+'<div class="detail">'+esc(c.ip)+'</div></span><button class="call" data-room="'+esc(c.ip+':'+Number(c.wsPort||48102))+'">Select</button></div>'
  const id=esc(c.id)
  const act=(op,label)=>'<button class="call" data-id="'+id+'" data-op="'+op+'">'+label+'</button>'
  return '<div><div class="row"><strong class="grp">'+icon(c.platform==='android'?'smartphone':'monitor')+esc(c.name)+'</strong><span class="detail">'+(c.pending?'Waiting':esc(c.transport)+' · '+(c.rttMs||0)+' ms'+(c.micActive?' · Mic live':''))+'</span></div>'+
   (c.pending?'<div class="row">'+act('approve','Allow')+act('trust','Trust')+act('block','Block')+'</div>':
   '<details><summary>Listener controls'+(c.muted?' · Muted':'')+'</summary>'+range('vol-'+id,'volume-2','Volume',Math.round((c.volume??1)*100),0,150)+range('delay-'+id,'timer','Delay',c.delay||0,-300,300,' ms')+'<div class="row">'+act('mute',c.muted?'Unmute':'Mute')+act('kick','Remove')+act('block','Block')+'</div></details>')+'</div>'
 }).join('')||'<div class="meta">'+(tab?'No listeners yet':'Looking for rooms on Wi-Fi…')+'</div>'
 if(el.dataset.last!==html){el.innerHTML=html;el.dataset.last=html;el.querySelectorAll("details").forEach(d=>d.open=opened.includes(d.querySelector("button")?.dataset.id));el.querySelectorAll('input').forEach(fillRange);icons()}
}
function paint(){
 const live=tab?host.running:client.connected
 const key=[tab,!!live,!!client.connecting,!!client.micSending,!!client.muted,!!host.masterMute,host.roomName,client.roomName,settings.sourceMode,tunnel.status].join('|')
 if(key!==prev){
 prev=key
 if(!web){$('hostTab').classList.toggle('active',tab);$('joinTab').classList.toggle('active',!tab)
 $('hostTab').dataset.active=!!host.running;$('joinTab').dataset.active=!!client.connected}
 $('status').textContent=tab?(live?'Live':'Ready to broadcast'):live?'Connected':client.connecting?'Connecting':'Listen'
 $('room').textContent=tab?(host.running?host.roomName:settings.roomName):live?client.roomName:client.connecting?'Joining room…':'Join a room'
 $('top').innerHTML=tab&&live&&!phone?btn('share','qr-code','Share room','primary'):''
 const stop=btn('stop','',tab?'Stop broadcast':client.connecting?'Cancel':'Disconnect','end')
 const start=btn('start','radio','Start broadcast','primary')
 const src='<select aria-label="Source" id="sourceMode" '+(live&&android?'disabled':'')+'>'+opts(sources,settings.sourceMode)+'</select>'
 const meta='<span id="meta" class="meta"></span>'
 const output=phone?'':device('playbackDeviceId','Speakers',false)
 $('actions').innerHTML=tab?(phone?meta+(live?btn('share','qr-code','Share room','primary'):'')+src:src+meta+(live?stop:start)):live?(phone?meta:output+meta+stop):meta
 $('bottom').innerHTML=phone&&(live||client.connecting&&!tab||tab)?(tab&&!live?start:stop):''
 let left='',right=''
 if(tab){
   left=(phone?'':'<h3>Audio controls</h3>')+(!live?field('roomName','Room name',settings.roomName):'')+
    choice('qualityId','Audio quality',formats)+(settings.sourceMode!=='mic'?volumes('systemGain','System volume'):'')+
    (settings.sourceMode!=='loopback'?volumes('micGain','Microphone gain'):'')+
    (live?toggle('masterMute','volume-x','Mute broadcast',host.masterMute):'')+
    line('lock-keyhole','Room PIN',btn('security','chevron-right','Enabled','tool'))
   right='<div class="row"><h3 id="count">Listeners</h3>'+btn('all','user-minus','Remove all')+'</div><div class="list" id="list"></div>'+
      (live?line('globe','Anywhere',btn('tunnel','',tunnel.status==='connected'?'Disable':['starting','downloading','retrying'].includes(tunnel.status)?'Cancel':tunnel.status==='error'?'Retry':'Enable','call'))+
        (!tunnel.status||['idle','error'].includes(tunnel.status)?choice('route','Anywhere provider',routes):'')+
        (tunnel.status==='error'?'<div class="detail">Try the other provider or share the local link.</div>':''):'')
 }else if(live){
   left=(phone?'':'<h3>Playback</h3>')+volumes('volume','Volume')+(phone?controls():'')+
    toggle('muted','volume-x','Mute playback',client.muted)+(!web||window.isSecureContext?toggle('mic','mic',client.micSending?'Microphone live':'Send microphone',client.micSending):'')
   right=(phone?'':'<h3>Sync settings</h3>'+controls())+'<div class="detail" id="stats"></div>'
 }else{
   left=(web?'':field('url','Room address or Anywhere link',settings.url||''))+field('pin','Room PIN',entered,'password')+
   (client.connecting?(phone?'':stop):'<div class="row">'+btn('join','headphones','Connect','primary')+(android?btn('scan','scan-line','Scan QR','call'):'')+'</div>')
   right=web?'':'<div class="row"><h3>Nearby rooms</h3>'+btn('rescan','refresh-cw','Refresh')+'</div><div class="list" id="list"></div>'
 }
 $('left').innerHTML=left;$('right').innerHTML=right
 unit.querySelectorAll('input[type=range]').forEach(fillRange);icons()
 }
 if(!activeSince&&host.running)activeSince=Date.now()
 if(!host.running)activeSince=0
 $('meta').textContent=tab?(host.running?((host.preset?.label||formats[settings.qualityId]).split('(')[0]+' · '+new Date(Date.now()-activeSince).toISOString().slice(11,19)):'PIN protected'):(live?[client.transport,client.codecLabel||formats[client.preset?.id]||client.preset?.id||'',client.rttMs+' ms ping'].join(' · '):client.errorMessage||'Use a Sound Sync 2 host')
 if($('count'))$('count').textContent='Listeners · '+(host.clients||[]).length
 if($('stats'))$('stats').textContent='Target '+(client.effectiveMs||settings.targetBufferMs)+' ms · '+(client.packetsLost||0)+' lost · '+(client.packetsReceived||0)+' received'
 $('network').textContent=host.running?(tunnel.publicUrl?(tunnel.verified===false?'Anywhere · Link unverified':'Anywhere live'):(host.primaryIp||'LAN')):client.connected?'Encrypted audio':'Sound Sync '+release
 if($('all'))$('all').hidden=!host.clients?.length
 if(tab&&host.errorMessage&&$('meta'))$('meta').textContent=host.errorMessage
 list()
}
function device(id,label,capture){
 const choices={default:'Default '+label}
 for(const d of (capture?devices.captureDevices:devices.renderDevices)||[])choices[d.id]=d.name
 return '<select aria-label="'+esc(label)+'" id="'+id+'">'+opts(choices,settings[id]||'default')+'</select>'
}
function dialog(title,html){
 $('dialog').innerHTML='<div class="row"><h3>'+title+'</h3>'+btn('closeDialog','x','')+'</div>'+html
 if(!$('dialog').open)$('dialog').showModal()
 icons()
}
function preferences(){
 settings.latency=presets[settings.targetBufferMs]?String(settings.targetBufferMs):'custom'
 dialog('Settings',choice('latency','Buffer preset',presets)+toggle('adaptive','activity','Adaptive buffering')+toggle('motion','waves','Animate waveform')+
 (!web?field('deviceName','Listener name',settings.deviceName)+toggle('direct','network','Direct internet audio')+'<div class="detail">For new sessions. Shares IP addresses with peers and STUN services when connecting to a supported Windows host.</div>'+toggle('approval','shield-check','Approve new listeners')+toggle('background','moon','Continue in background')+
 (android?toggle('voiceProcessing','mic','Echo and noise reduction'):'<div class="field"><span>System audio capture</span>'+device('renderDeviceId','speakers',false)+'</div><div class="field"><span>Microphone input</span>'+device('captureDeviceId','microphone',true)+'</div><div class="field"><span>Return audio output</span>'+device('hostPlayback','speakers',false)+'</div>'+toggle('playClientAudioOnPc','volume-2','Play listener microphones')+toggle('relayClientAudioToRoom','users','Relay microphones to room')+btn('refresh','refresh-cw','Refresh devices')+btn('firewall','shield','Allow private network access'))+
 btn('clear','eraser','Forget address and device permissions'):'')+'<div class="line detail">Sound Sync '+esc(release)+' · Iris<br>Buffer targets exclude hardware delay. '+(web?'Use browser playback only on a trusted network.':'Trust and block apply to the current host process.')+'</div>')
}
function security(){
 dialog('Room access',field('newPin','Room PIN · share separately',pin)+btn('generate','refresh-cw','Generate a new PIN')+toggle('approval','shield-check','Approve new listeners')+'<p class="detail">Changing the PIN disconnects listeners. Use at least 12 characters for Anywhere.</p>'+btn('applyPin','lock','Apply PIN','primary'))
}
async function share(local=false){
 const remote=!local&&tunnel.publicUrl
 const addr=remote||'http://'+(host.interfaces?.some(i=>i.address===settings.shareIp)?settings.shareIp:host.primaryIp)+':'+(host.webPort||48102)
 const ifaces=host.interfaces||[]
 const switchLink=tunnel.publicUrl?line(local?'wifi':'globe',local?'Local network':tunnel.verified?'Anywhere · Verified':'Anywhere · Unverified',btn('switchLink','',local?'Use Anywhere':'Use local link','call')):''
 const warning=remote&&tunnel.verified===false?'<p class="detail">This network could not verify the link. Use the local link on Wi-Fi, or disable Anywhere and choose another provider.</p>':''
 dialog('Share room',switchLink+warning+(!remote&&ifaces.length>1?choice('shareIp','Network',Object.fromEntries(ifaces.map(i=>[i.address,i.name+' · '+i.address]))):'')+
 '<img id="code" alt="Room QR code"><div class="hint">'+esc(addr)+'</div><div class="row">'+btn('copy','copy','Copy link','call')+btn('security','lock','Room PIN')+'</div><div class="detail">Send the PIN separately to your listeners.</div>')
 const code=$('code')
 code.dataset.addr=addr
 code.dataset.local=String(local)
 if($('switchLink'))$('switchLink').onclick=()=>share(!local).catch(err)
 $('copy').onclick=()=>android?bridge('copy',{text:addr}):api.app.copyText(addr)
 if(android)bridge('qr',{text:addr})
 else {const url=await api.app.makeQr(addr);if($('code')===code)code.src=url}
}
async function click(e){
 const b=e.target.closest('button');if(!b)return
 const {id,room,op,tone}=b.dataset
 if(tone){settings.tone=tone;theme();save();return}
 if(room){settings.url=room;$('url').value=room;$('pin').focus();return}
 if(op){const c=host.clients.find(x=>x.id===id);return command('manage',{op,id,value:!c?.muted})}
 switch(b.id){
 case 'minimize':case 'maximize':case 'close':return api.win[b.id]()
 case 'hostTab':case 'joinTab':tab=b.id==='hostTab';paint();break
 case 'theme':settings.dark=!settings.dark;theme();save();break
 case 'prefs':preferences();break
 case 'closeDialog':$('dialog').close();break
 case 'start':
   if(settings.roomName.trim().length<1)return note('Enter a room name')
   b.disabled=true
   try{await command('start',{...settings,playbackDeviceId:settings.hostPlayback||'default',roomPin:pin})}
   finally{setTimeout(()=>b.disabled=false,900)}
   break
 case 'stop':return command(tab?'stop':'disconnect')
 case 'share':return share()
 case 'security':security();break
 case 'generate':$('newPin').value=random();break
 case 'applyPin':{
   const p=$('newPin').value.trim()
   if(p.length<(!tunnel.status||tunnel.status==='idle'?8:12)){ $('newPin').setCustomValidity('Use a longer PIN');$('newPin').reportValidity();return }
   if(host.running)await command('host',{roomPin:p})
   pin=p;$('dialog').close();note('Room PIN updated');break
 }
 case 'join':
   entered=$('pin').value.trim()
   if(entered.length<8)return note('Enter the host’s room PIN')
   if(!web&&!settings.url?.trim())return note('Select a nearby room or enter its address')
   save();return command('join',{...settings,pin:entered})
 case 'scan':case 'rescan':return command(b.id)
 case 'tunnel':
   if(['starting','downloading','retrying','connected'].includes(tunnel.status))return android?bridge('tunnelStop'):api.tunnel.stop()
   if(pin.length<12)return security()
   if(android)return bridge('tunnel',{route:settings.route})
   {
     const result=await api.tunnel.start(settings.route)
     if(result?.error)return note(result.error)
     if(result?.publicUrl&&host.running){update({tunnel:result});await share()}
   }
   break
 case 'clear':settings.url='';entered='';save();await command('manage',{op:'clear'});prev='';paint();$('dialog').close();note('History and permissions cleared');break
 case 'all':return command('manage',{op:'all'})
 case 'refresh':devices=await api.audio.listDevices();preferences();break
 case 'firewall':{const res=await api.app.allowFirewall();$('dialog').close();note(res.ok?'Private network access enabled':'Access was not changed');break}
 }
}
async function change(r){
 const key=r.id
 let value=r.type==='checkbox'?r.checked:r.type==='range'?+r.value:r.value
 if(r.type==='range')fillRange(r)
 if(key==='pin'){entered=value;return}
 if(key==='url'){settings.url=value.replace(/:48103\/?$/,':48102');return}
 if(key==='newPin'){r.setCustomValidity('');return}
 if(key==='mic')return command('mic')
 if(key.startsWith('vol-')||key.startsWith('delay-'))return command('manage',{op:key.startsWith('vol-')?'gain':'delay',id:key.slice(key.indexOf('-')+1),value:key.startsWith('vol-')?value/100:value})
 if(['volume','systemGain','micGain'].includes(key))value/=100
 if(key==='masterMute')return command('host',{masterMute:value})
 if(key==='muted')return command('client',{muted:value})
 if(!key)return
 settings[key]=value;save()
 if(key==='shareIp')return share(true)
 if(key==='latency'&&value!=='custom'){settings.targetBufferMs=+value;save();await command('client',{targetBufferMs:+value});prev='';paint()}
 if(['playbackDeviceId','volume','syncOffsetMs','targetBufferMs','adaptive'].includes(key))await command('client',{[key]:value})
 if(key==='direct'&&(host.running||client.connected))note('Restart the room or reconnect to apply this change.')
 if(key==='background'&&api)api.app.behind(value)
 if(['sourceMode','systemGain','micGain','qualityId','approval','playClientAudioOnPc','relayClientAudioToRoom','captureDeviceId','renderDeviceId','hostPlayback','roomName'].includes(key)){
   if(host.running)await command('host',{[key==='hostPlayback'?'playbackDeviceId':key]:value})
   if(key==='sourceMode')paint()
 }
 if(android&&['background','voiceProcessing','adaptive','direct','approval'].includes(key))bridge('options',settings)
}
const err=e=>note(e.message||String(e))
unit.addEventListener('click',e=>click(e).catch(err))
unit.addEventListener('input',e=>change(e.target).catch(err))
unit.addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.id==='pin')$('join')?.click()})
unit.classList.add(phone?'phone':'desk')
$('header').innerHTML='<div class="brand">'+icon('audio-lines')+'Sound Sync</div>'+(web?'':'<div class="tabs">'+btn('hostTab','radio','Broadcast','')+btn('joinTab','headphones','Listen','')+'</div>')+
 '<div class="grp tools">'+btn('theme','sun','Light','mode')+btn('prefs','settings','')+'</div>'+(phone?'':'<div class="grp win">'+btn('minimize','minus','')+btn('maximize','square','')+btn('close','x','')+'</div>')
theme();paint();save()
if(api||android){
 const badge=document.createElement('span')
 badge.className='release'
 badge.textContent=(android?'v':'Iris ')+release
 $('header').querySelector('.brand').append(badge)
 document.title='Sound Sync Iris '+release
}
if(api){
 api.host.onState(host=>update({host}));api.client.onState(client=>update({client}));api.client.onDiscovered(hosts=>update({hosts}))
 api.host.onMeter(m=>{if(tab)meter(m)});api.client.onMeter(m=>{if(!tab)meter(m)})
 api.client.onError(note);api.app.onLog(m=>{if(/error|failed|exited/i.test(m))note(m)})
 api.tunnel.onStatus(t=>{update({tunnel:t});if(t.message)note(t.message)})
 api.app.behind(settings.background)
 Promise.all([api.host.getState(),api.client.getState(),api.audio.listDevices(),api.tunnel.getStatus()]).then(([h,c,d,t])=>{
  devices=d;tab=!c.connected&&!c.connecting;prev='';update({host:h,client:c,tunnel:t})
 }).catch(err)
 navigator.mediaDevices?.addEventListener('devicechange',async()=>{devices=await api.audio.listDevices();prev='';paint()})
}
if(android)bridge('ready',settings)
setInterval(()=>{if(!document.hidden)paint()},1000)
const ribbons=[];let phase=0,amplitude=0;
function createRibbon(unit,wave,phone){
 const canvas=wave.querySelector('canvas'),ctx=canvas.getContext('2d')
 let w=0,h=0,ratio=0,key='',paint,halo
 function resize(){
  w=wave.clientWidth;h=wave.clientHeight;ratio=Math.min(2.5,Math.max(1.5,window.devicePixelRatio||1))
  canvas.width=Math.round(w*ratio);canvas.height=Math.round(h*ratio)
  ctx.setTransform(ratio,0,0,ratio,0,0);key=''
 }
 const observer=new ResizeObserver(()=>{resize();paintWave(phase)})
 observer.observe(wave)
 function paintWave(t){
  if(!w||!h||wave.hiddenMotion)return
  const dark=unit.classList.contains('night'),id=settings.tone+dark
  if(key!==id){
   key=id
   const cool={'Gold & violet':['#8c508d','#8348b4','#a078df'],'Aubergine':['#934766','#8d4372','#cd87b3'],'Iris':['#864990','#6f51c3','#9990f5'],'Ink blue':['#76587e','#5367ab','#86a6da']}[settings.tone]
   const stops=dark?['#a36423','#e6ac47','#be763d','#a85d65',...cool]:['#905120','#bc7518','#aa5630','#8d4554',cool[0],tones[settings.tone],cool[1]]
   paint=ctx.createLinearGradient(0,0,w,0)
   halo=ctx.createLinearGradient(0,0,w,0)
   stops.forEach((c,i)=>{const x=[0,.16,.31,.46,.61,.83,1][i];paint.addColorStop(x,c);halo.addColorStop(x,c+'20')})
  }
  ctx.clearRect(0,0,w,h)
  ctx.lineJoin='round';ctx.lineCap='round'
  const n=phone?15:23,samples=Math.max(100,Math.ceil(w/2.6))
  const tau=2*Math.PI,pi=Math.PI
  const a=Math.sin(t*.53),b=Math.cos(t*.71),rate=phone?1.77:2.05
  const center=[],spread=[],curl=[]
  for(let j=0;j<=samples;j++){
   const x=j/samples,u=tau*x
   const strength=(.38+.62*Math.pow(Math.sin(pi*x),.64))*(.58+.54*amplitude)
   const k=u*rate-t*1.09+.3*Math.sin(u*1.4+t*.48)
   center[j]=h*(.5+strength*(.115*Math.sin(k+.47)+.055*Math.cos(u*1.2+t*.84)+.023*Math.cos(u*3.15-t*.76)))
   spread[j]=h*strength*(.268+.041*a)*Math.sin(k+.74+.48*Math.cos(u+t*.6))
   curl[j]=h*strength*(.084+.018*b)*Math.cos(u*2.65+t*.8)
  }
  function thread(f){
   const p=new Path2D()
   for(let j=0;j<=samples;j++){
    const x=j/samples,y=center[j]+spread[j]*f+curl[j]*(1-f*f)+h*.016*Math.sin(t*.91+tau*3*x+f*2.4)
    if(j===0)p.moveTo(0,y);else p.lineTo(x*w,y)
   }
   return p
  }
  ctx.globalCompositeOperation='source-over'
  if(dark){
   ctx.strokeStyle=halo;ctx.globalAlpha=.35;ctx.lineWidth=phone?10:18
   for(let i=-3;i<=3;i++)ctx.stroke(thread(i/3))
  }
  ctx.strokeStyle=paint
  for(let i=0;i<n;i++){
   const f=2*i/(n-1)-1,edge=i===0||i===n-1
   ctx.globalAlpha=edge ? .98:.51+.28*Math.abs(f)
   ctx.lineWidth=edge?(phone?1.1:1.38):(phone ? .68:.9)
   ctx.stroke(thread(f))
  }
  ctx.globalAlpha=1
 }
 resize()
 ribbons.push({paintWave,dispose:()=>observer.disconnect()})
}

createRibbon(unit,$('wave'),phone)
let last=0
function tick(now){
 if(!document.hidden&&now-last>(phone?33:24)){
   const live=tab?host.running:client.connected
   amplitude+=((live&&now-lastMeter<350?Math.sqrt(level):0)-amplitude)*.22
   if(settings.motion)phase+=Math.min(0.12,(now-last)/1000)*(live?1.35:.42)
   if(live||now-last>(settings.motion?85:350)||last===0){ribbons[0].paintWave(phase);last=now}
 }
 requestAnimationFrame(tick)
}
requestAnimationFrame(tick)
})()
