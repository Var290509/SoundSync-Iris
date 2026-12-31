const {app,BrowserWindow,ipcMain}=require('electron'),path=require('path'),fs=require('fs'),assert=require('assert')
app.setPath('userData',path.resolve('work/ui-data'))
app.on('window-all-closed',()=>{})
app.disableHardwareAcceleration()
const log=path.resolve("work/check.txt")
fs.writeFileSync(log,'')
console.log=(...items)=>fs.appendFileSync(log,JSON.stringify(items)+'\n')
console.error=(e,more)=>console.log(e.stack,more)
app.commandLine.appendSwitch('mute-audio')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const {AudioHost}=require('../windows/src/audio-host')
const h=new AudioHost({webPlayerPath:path.resolve('windows/web-player/index.html')})
const http=require('http'),dgram=require('dgram')
const listen=http.Server.prototype.listen,bind=dgram.Socket.prototype.bind
http.Server.prototype.listen=function(port,host,...args){return listen.call(this,port,'127.0.0.1',...args)}
dgram.Socket.prototype.bind=function(port,host,...args){return bind.call(this,port,'127.0.0.1',...args)}
h.wsPort=49852;h.udpAudioPort=49851;h._startDiscovery=h._startCapture=()=>{}
let errors=[]
ipcMain.handle('app:makeQr',(_e,text)=>require('../windows/node_modules/qrcode').toDataURL(text))
for(const [name,result] of Object.entries({'app:behind':true,'host:getState':{clients:[]},'client:getState':{},'audio:listDevices':{},'tunnel:getStatus':{}}))ipcMain.handle(name,()=>result)
async function check(){
 for(const mode of ['windows','android','browser']){
  const webPreferences={backgroundThrottling:false,offscreen:true}
  const packaged=mode==='windows'&&process.argv.includes('--check-iris-package')
  const release=require('../windows/package.json')
  const src=packaged?'windows/'+release.build.directories.output+'/win-unpacked/resources/app.asar/src':'windows/src'
  if(packaged){
    {
      const resourcesPath=path.resolve(src,'../..')
      const packagedModule={exports:{}}
      const source=fs.readFileSync(path.resolve(src,'tunnel.js'),'utf8')
      require('vm').runInNewContext(source,{require,module:packagedModule,process:{resourcesPath},__dirname:path.resolve(src)})
      const {TunnelManager}=packagedModule.exports
      const tunnel=new TunnelManager(path.resolve('work/tunnel-test'))
      const verified=await tunnel.ensureCloudflared()
      assert.strictEqual(verified,path.join(resourcesPath,'bin/cloudflared.exe'))
      const version=require('child_process').execFileSync(verified,['--version'],{encoding:'utf8',windowsHide:true})
      assert(version.includes('2026.11.2'))
      console.log('PASS packaged Cloudflare helper verification and launch',version.trim())
    }
  }
  if(mode==='windows'){
    webPreferences.preload=path.resolve(src,'preload.js')
    webPreferences.additionalArguments=['--iris-version='+require('../windows/package.json').version]
  }
  if(mode==='android')webPreferences.preload=path.resolve('work/dummy.cjs')
  const w=new BrowserWindow({show:false,width:mode==='windows'?1120:390,height:mode==='windows'?760:850,webPreferences})
  w.webContents.on('console-message',(ev,l,t)=>{if(l>=3)errors.push(t)})
  const run=code=>w.webContents.executeJavaScript(code,true)
  if(mode==='browser'){
    await h.start({roomPin:'loopbacktest123',qualityId:'adpcm_48k_stereo'})
    await w.loadURL('http://127.0.0.1:49852/')
    await run("document.querySelector('#pin').value='loopbacktest123';document.querySelector('#join').click()")
    await sleep(500)
    for(let i=0;i<40;i++)h._process5msChunk(new Int16Array(480).fill(500),null)
    await sleep(1700)
    console.log('Web session',h.getState().clients.length,await run("document.querySelector('#stats')?.textContent"))
  }else{
    await w.loadFile(path.resolve(src,'renderer/index.html'))
    if(packaged){
      assert.strictEqual(await run("document.title"),"Sound Sync Iris "+release.version)
      assert.strictEqual(await run("document.querySelector('.release').textContent"),"Iris "+release.version)
      assert(await run("!!document.querySelector('#wave canvas') && document.querySelector('#app').classList.contains('night')"))
      await sleep(550)
      fs.writeFileSync('work/iris-start.png',(await w.webContents.capturePage()).toPNG())
    }
    await run("document.querySelector('#prefs').click();document.querySelector('#closeDialog').click();document.querySelector('#theme').click();document.querySelector('#theme').click();document.querySelector('#joinTab').click();document.querySelector('#hostTab').click()")
    if(mode==='android')await run("document.querySelector('#joinTab').click();window.irisUpdate({client:{connected:true,roomName:'Studio PC',transport:'LAN UDP',rttMs:5,codecLabel:'PCM 48 kHz'},meter:{peak:.27}})")
    else await run("window.irisUpdate({host:{running:true,roomName:'Studio PC',clients:[{id:'1',name:'Pixel 8',platform:'android',transport:'udp',rttMs:4}]},meter:{peak:.25}})")
  }
  w.webContents.invalidate();await sleep(500)
  const shot=await w.webContents.capturePage()
  fs.writeFileSync('work/'+mode+'.png',shot.toPNG())
  console.log(mode,await run("[document.querySelector('#status').innerText,document.documentElement.scrollWidth,innerWidth,document.querySelectorAll('svg').length]"))
  console.log(mode, await run("document.body.innerText.slice(0,500)"))
  if(mode!=='browser'){
    const snap=async name=>{
      w.webContents.invalidate();await sleep(220)
      assert(await run("document.documentElement.scrollWidth<=innerWidth"),name+' overflow')
      fs.writeFileSync('work/'+name+'.png',(await w.webContents.capturePage()).toPNG())
    }
    await run("document.querySelector('#hostTab').click();document.querySelector('#security').click()")
    assert(await run("document.querySelector('#newPin').value.length===8"))
    await run("document.querySelector('#generate').click()")
    assert(await run("document.querySelector('#newPin').value.length===8"))
    await run("document.querySelector('#closeDialog').click();window.irisUpdate({host:{running:true,roomName:'Studio PC',clients:[]},tunnel:{status:'idle'}})")
    if(mode==='android'){
      await snap('android-broadcast')
      assert(await run("document.querySelector('#stop').getBoundingClientRect().bottom<=innerHeight"),'Stop broadcast off screen')
    }
    await run("document.querySelector('#tunnel').click()")
    assert(await run("document.querySelector('#newPin').value.length===12 && document.querySelector('#newPin').minLength===12"))
    const fit=await run(`(()=>{
      const field=document.querySelector('#newPin'),css=getComputedStyle(field)
      const ctx=document.createElement('canvas').getContext('2d')
      ctx.font=css.font;ctx.letterSpacing=css.letterSpacing
      return [ctx.measureText(field.value).width,field.clientWidth-parseFloat(css.paddingLeft)-parseFloat(css.paddingRight),field.scrollWidth,field.clientWidth]
    })()`)
    console.log('PIN text and usable width',mode,fit)
    assert(fit[0]<=fit[1],'PIN clipped')
    await run("document.querySelector('#newPin').value='SHORTPIN';document.querySelector('#applyPin').click()")
    assert(await run("document.querySelector('#dialog').open && !document.querySelector('#newPin').validity.valid"))
    await run("document.querySelector('#generate').click()")
    assert(await run("document.querySelector('#newPin').validity.valid && document.querySelector('#newPin').value.length===12"))
    await run("document.querySelector('#closeDialog').click();window.irisUpdate({host:{running:false,clients:[]},client:{connected:false}});document.querySelector('#joinTab').click()")
    await snap(mode+'-join')
    await run("window.irisUpdate({client:{connected:true,roomName:'Studio PC',transport:'LAN UDP',rttMs:5,codecLabel:'PCM 48 kHz'},meter:{peak:.27}})")
    assert(await run("['targetBufferMs','syncOffsetMs','volume','muted','mic'].every(id=>{const el=document.getElementById(id), help=document.getElementById(el.getAttribute('aria-describedby'));return help.textContent.length>10&&help.getBoundingClientRect().top>=el.getBoundingClientRect().bottom})"))
    if(mode==='windows')await snap('windows-listen')
    await run("document.querySelector('#theme').click();document.querySelector('#prefs').click()")
    assert(await run("document.querySelectorAll('#palette button').length===4 && !!document.getElementById('help-adaptive')"))
    await snap(mode+'-preferences')
    await run("document.querySelector('#closeDialog').click();document.querySelector('#theme').click();document.querySelector('#hostTab').click()")
    console.log('PASS local and Anywhere PIN lengths, slider explanations, settings and layouts',mode)
  }
  if(packaged){
    await run("window.irisUpdate({host:{running:true,roomName:'Studio PC',primaryIp:'192.168.1.2',clients:[]},tunnel:{status:'connected',publicUrl:'https://example.trycloudflare.com',verified:false}});document.querySelector('#share').click()")
    await sleep(350)
    assert(await run("document.querySelector('#dialog').innerText.includes('Unverified') && document.querySelector('#code').naturalWidth>0"))
    await run("document.querySelector('#switchLink').click()")
    assert(await run("document.querySelector('#dialog').innerText.includes('192.168.1.2:48102')"))
    await run("document.querySelector('#switchLink').click();window.irisUpdate({tunnel:{status:'connected',publicUrl:'https://example.trycloudflare.com',verified:true}})")
    assert(await run("document.querySelector('#dialog').innerText.includes('Anywhere · Verified')"))
    await run("window.irisUpdate({tunnel:{status:'idle'}})")
    assert(await run("!document.querySelector('#dialog').open"))
    console.log('PASS unverified/verified link states, local QR switch and stale-link dismissal')
  }
  w.destroy()
 }
 await h.stop()
 console.log('UI errors',errors);assert(!errors.length)
}
app.whenReady().then(check).then(()=>app.exit(0)).catch(e=>{console.error(e,errors);app.exit(1)})
setTimeout(()=>app.exit(2),120000)
