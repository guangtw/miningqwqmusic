import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extract } from './extract.mjs';

const [page, dependencyRoot = process.cwd()] = process.argv.slice(2);
if (!page) throw Error('Pass the local frozen HTML path');
const require = createRequire(pathToFileURL(resolve(dependencyRoot, 'package.json')));
const { chromium } = require('@playwright/test');
const { files, bank, worklet, hashes } = extract(page);
assert.deepEqual(hashes, JSON.parse(readFileSync(new URL('sha256.json', import.meta.url), 'utf8')).hashes);
for (const [name, source] of Object.entries(files)) {
  assert.equal(readFileSync(new URL('frozen/'+name, import.meta.url), 'utf8').replaceAll('\r\n', '\n'), source);
}
function change(source, before, after) {
  assert.equal(source.split(before).length, 2, before);
  return source.replace(before, after);
}
// Test-only EQ bypass leaves the exact DSP intact and disconnects control output from
// its native EQ parameters before playback. Product automation is still Claude's task.
const tonal = change(files['smart-eq.js'], 'filters.forEach((b,i)=>detector.connect(b.gain,i));',
  'if(eqOn)filters.forEach((b,i)=>detector.connect(b.gain,i));');
const contour = change(files['stage-and-contour.js'], 'detector.connect(bass.gain,0);detector.connect(presence.gain,1);',
  'if(eqOn){detector.connect(bass.gain,0);detector.connect(presence.gain,1);}');
const graph = change(contour, 'return {tonal,contour,comparison,master,start()', 'return {tonal,contour,comparison,master,input,directSide,start()');
const source = [
  'let eqOn=true; const audio={paused:false};',
  bank, 'const detectorText='+JSON.stringify(worklet)+';', files['comparison.js'], tonal, graph
].join('\n');
const server=createServer((req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end('<!doctype html><script>'+source+'</script>');
});
await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
let browser;
try {
  browser=await chromium.launch({channel:process.env.SPATIAL_BROWSER || 'msedge',headless:true});
  const tab=await browser.newPage();
  await tab.goto('http://127.0.0.1:'+server.address().port);
  const stats=await tab.evaluate(async ()=>{
    const sqrtPower=(array,start,stop)=>{
      let sum=0;for(let i=start;i<stop;i++)sum+=array[i]**2;return Math.sqrt(sum/(stop-start));
    };
    async function render(rate, waveform, enabled, mining) {
      eqOn=enabled;
      const n=rate*4,ctx=new OfflineAudioContext(2,n,rate),src=ctx.createBufferSource();
      const b=ctx.createBuffer(2,n,rate),left=b.getChannelData(0),right=b.getChannelData(1);
      for(let i=0;i<n;i++){
        const t=i/rate, [l,r]=waveform(t);
        left[i]=l;right[i]=r;
      }
      src.buffer=b;
      ctx.createMediaElementSource=()=>src;
      const g=buildGraph(ctx,()=>{});
      if(!mining){
        g.master.disconnect();
        if(enabled){
          const split=ctx.createChannelSplitter(2),m=ctx.createGain(),s=ctx.createGain();
          src.connect(split);
          for(const [target,ch,v] of [[m,0,.5],[m,1,.5],[s,0,.5],[s,1,-.5]]){
            const amp=ctx.createGain();amp.gain.value=v;split.connect(amp,ch);amp.connect(target);
          }
          const originalLoader=ctx.audioWorklet.addModule.bind(ctx.audioWorklet);
          // buildGraph has registered the shared Worklet in this context.
          await g.comparison.ready;
          ctx.audioWorklet.addModule=()=>Promise.resolve();
          const eq=buildTonalStage(ctx,m,s);eq.select(1);
          const eqOnly=buildRoomContour(ctx,eq,m,s,s);
          await eqOnly.ready;
          ctx.audioWorklet.addModule=originalLoader;
          // The original side goes through the EQ only. Subtract the spatial ambience
          // branch by setting its output gain to zero before starting the source.
          eqOnly.ambience.gain.value=0;
          eqOnly.join.connect(ctx.destination);
        }else{
          await g.comparison.ready;
          src.connect(ctx.destination);
        }
      }else{
        g.comparison.select(1);
        await g.comparison.ready;
      }
      src.start();
      const wave=await ctx.startRendering();
      return {l:wave.getChannelData(0),r:wave.getChannelData(1),left,right};
    }
    const pan=t=>{const x=.23*Math.sin(2*Math.PI*800*t);return t<2?[x,0]:[0,x];};
    const center=t=>{const x=.09*Math.sin(2*Math.PI*77*t)+.16*Math.sin(2*Math.PI*1860*t);return [x,x];};
    const maxDiff=(a,b)=>a.reduce((max,v,i)=>Math.max(max,Math.abs(v-b[i])),0);
    const results=[];
    for (const rate of [44100,48000,96000]){
      const p=await render(rate,pan,true,true),on=await render(rate,center,true,true),off=await render(rate,center,false,true);
      const dryOff=await render(rate,center,false,false),dryOn=await render(rate,center,true,false);
      let sideDelta=0,sidePeak=0;
      for(let i=0;i<on.l.length;i++){
        const a=(on.l[i]-on.r[i])*.5,b=(off.l[i]-off.r[i])*.5;
        sideDelta=Math.max(sideDelta,Math.abs(a-b));sidePeak=Math.max(sidePeak,Math.abs(a));
      }
      const left=20*Math.log10(sqrtPower(p.l,rate,2*rate)/sqrtPower(p.r,rate,2*rate));
      const right=20*Math.log10(sqrtPower(p.r,3*rate,4*rate)/sqrtPower(p.l,3*rate,4*rate));
      results.push({rate,left,right,sideDelta,sidePeak,
        miningToggle:maxDiff(on.l,off.l),rawToggle:maxDiff(dryOn.l,dryOff.l),
        rawIdentity:Math.max(maxDiff(dryOff.l,dryOff.left),maxDiff(dryOff.r,dryOff.right)),
        eqOnlySide:maxDiff(dryOn.l,dryOn.r)});
    }
    const r=48000,n=r*2,ctx=new OfflineAudioContext(2,n,r);
    const url=URL.createObjectURL(new Blob([detectorText],{type:'text/javascript'}));
    await ctx.audioWorklet.addModule(url);URL.revokeObjectURL(url);
    const a=ctx.createBufferSource(),b=ctx.createBufferSource();
    for(const [node,hz] of [[a,123],[b,257]]){
      const buffer=ctx.createBuffer(2,n,r);
      for(let c=0;c<2;c++){const x=buffer.getChannelData(c);for(let i=0;i<n;i++)x[i]=.2*Math.sin(2*Math.PI*hz*i/r);}
      node.buffer=buffer;node.start();
    }
    const master=ctx.createGain();master.connect(ctx.destination);
    const router=buildComparison(ctx,a,b,master,{ready:Promise.resolve(),select(){}},0);
    await router.ready;
    const marks=[];
    for(const [time,mode] of [[.4,1],[.7,0],[.716,1],[1.2,0]]){
      ctx.suspend(time).then(()=>{
        marks.push([ctx.currentTime,mode]);
        Object.defineProperty(ctx,'state',{value:'running',configurable:true});router.select(mode);
        delete ctx.state;ctx.resume();
      });
    }
    const wave=(await ctx.startRendering()).getChannelData(0);
    let err=0,previous=0,target=0,start=0,next=0;
    const blend=t=>previous+(target-previous)*Math.max(0,Math.min(1,(t-start)/.035));
    for(let i=0;i<n;i++){
      const t=i/r;
      if(marks[next]&&i>=Math.round(marks[next][0]*r)){
        previous=blend(marks[next][0]);[start,target]=marks[next++];
      }
      const mix=blend(t),x=a.buffer.getChannelData(0)[i],y=b.buffer.getChannelData(0)[i];
      err=Math.max(err,Math.abs(wave[i]-(x+mix*(y-x))));
    }
    return {results,switchError:err,switches:marks.length};
  });
  for(const row of stats.results){
    assert(row.left>6&&row.right>6&&row.sideDelta<2e-6,JSON.stringify(row));
    assert(row.rawIdentity===0&&row.eqOnlySide===0&&row.miningToggle>.001&&row.rawToggle>.001,JSON.stringify(row));
  }
  assert(stats.switches===4&&stats.switchError<1e-5,JSON.stringify(stats));
  console.log(JSON.stringify({engine:browser.version(),...stats},null,2));
} finally {
  await browser?.close();
  server.close();
}
