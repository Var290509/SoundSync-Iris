const {PNG}=require('../windows/node_modules/pngjs')
const png=new PNG({width:512,height:512})
const clamp=n=>Math.min(1,Math.max(0,n))
const blend=(left,right,t)=>left.map((c,i)=>Math.round(c+(right[i]-c)*clamp(t)))
const bars=[42,85,148,78,119,66,32]
for(let y=0;y<512;y++)for(let x=0;x<512;x++){
  const dx=x-255.5,dy=y-255.5
  const edge=121-Math.hypot(Math.max(0,Math.abs(dx)-121),Math.max(0,Math.abs(dy)-121))
  const i=Math.max(0,Math.min(6,Math.round(dx/60)+3))
  const dist=Math.hypot(dx-(i-3)*60,Math.max(0,Math.abs(dy)-bars[i]))
  const gold=[255,201,92],violet=[174,137,255],peach=[238,146,130]
  const tone=x<256?blend(gold,peach,(x-112)/144):blend(peach,violet,(x-256)/130)
  let color=blend([57,34,88],[21,15,31],(x+y)/920)
  color=blend(color,tone,clamp(9-edge)*.85)
  color=blend(color,tone,20-dist)
  png.data.set([...color,Math.round(255*clamp(edge))],(y*512+x)*4)
}
require('node:fs').writeFileSync('windows/assets/iris.png',PNG.sync.write(png))
