const fs=require('fs'),esbuild=require('esbuild')
const read=f=>fs.readFileSync('windows/src/renderer/'+f,'utf8')
const js=esbuild.buildSync({entryPoints:['work/browser.js'],bundle:true,minify:true,platform:'browser',write:false,target:'chrome90'}).outputFiles[0].text
const body=read('index.html').split('<body>')[1].split('<script')[0]
const safe=x=>x.replace(/<\/script/gi,'<\\/script')
const html='<!doctype html><html><head><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; connect-src ws: wss:; base-uri \'none\'; form-action \'none\'"><title>Sound Sync • Listen</title><style>'+read('styles.css')+'#snd-wave{max-width:550px;margin:auto}</style></head><body>'+body+[js,read('lucide.min.js'),read('app.js')].map(j=>'<script>'+safe(j)+'\n</script>').join('')+'</body></html>'
fs.mkdirSync('android/app/src/main/assets',{recursive:true})
for(const path of ['windows/web-player/index.html','android/app/src/main/assets/player.html'])fs.writeFileSync(path,html)
