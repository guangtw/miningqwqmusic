function buildRoomContour(ctx,tonal,originalMid,originalSide,alignedSide,onGains){
  function filter(input,type,hz,q){
    const node=ctx.createBiquadFilter();node.type=type;node.frequency.value=hz;node.Q.value=q;
    if(type==='peaking'){node.gain.value=0;try{node.gain.automationRate='k-rate';}catch{}}
    input.connect(node);return node;
  }
  function firstOrder(input,hz,high){
    const k=Math.tan(Math.PI*hz/ctx.sampleRate),d=1+k;
    const b=high?[1/d,-1/d]:[k/d,k/d];
    const node=ctx.createIIRFilter(b,[1,(k-1)/d]);input.connect(node);return node;
  }
  function scaled(input,destination,level){
    const amp=ctx.createGain();amp.gain.value=level;input.connect(amp);amp.connect(destination);
  }
  const bass=filter(tonal.mid,'peaking',77,.93);
  const presence=filter(bass,'peaking',1860,.94);
  // Derive every additional spatial cue strictly from the input difference channel.
  const band=firstOrder(firstOrder(alignedSide,390,true),6100,false);
  const ambience=ctx.createGain();
  scaled(band,ambience,.16);
  for(const [seconds,amount] of [[.0113,.069],[.0187,-.042]]){
    const delay=ctx.createDelay(.04);delay.delayTime.value=seconds;
    band.connect(delay);scaled(delay,ambience,amount);
  }
  const side=ctx.createGain();tonal.side.connect(side);ambience.connect(side);
  const left=ctx.createGain(),right=ctx.createGain(),join=ctx.createChannelMerger(2);
  presence.connect(left);presence.connect(right);side.connect(left);scaled(side,right,-1);
  left.connect(join,0,0);right.connect(join,0,1);
  let detector;
  const ready=tonal.ready.then(()=>{
    detector=new AudioWorkletNode(ctx,'bass-contour',{numberOfInputs:5,numberOfOutputs:2,outputChannelCount:[1,1],channelCount:1,channelCountMode:'explicit'});
    const lowBand=filter(tonal.mid,'bandpass',77,.85);
    filter(lowBand,'lowpass',150,-3.01).connect(detector,0,0);
    tonal.mid.connect(detector,0,1);
    filter(originalMid,'bandpass',1800,.83).connect(detector,0,2);
    filter(originalSide,'bandpass',1800,.83).connect(detector,0,3);
    filter(originalMid,'highpass',5700,Math.SQRT1_2).connect(detector,0,4);
    detector.connect(bass.gain,0);detector.connect(presence.gain,1);
    detector.port.onmessage=e=>onGains?.(e.data);
  });
  return {join,ready,ambience,get detector(){return detector;},
    reset(){detector?.port.postMessage(0);},
    width(value,when){ambience.gain.setTargetAtTime(1.10-.28*value,when,1.1);}
  };
}

function buildGraph(ctx,onMeter,onContour) {
  const rate=ctx.sampleRate;
  const rates=Object.keys(bank).map(Number);
  const reference=rates.reduce((a,b)=>Math.abs(a-rate)<Math.abs(b-rate)?a:b);
  const filters=bank[reference].map(text=>new Float32Array(Uint8Array.from(atob(text),c=>c.charCodeAt(0)).buffer));
  const gain=value=>{const node=ctx.createGain();node.gain.value=value;return node;};
  function convolver(h) {
    let samples=h;
    if(rate!==reference) {
      samples=new Float32Array(Math.round((h.length-1)*rate/reference)+1);
      for(let i=0;i<samples.length;i++) {
        const pos=i*reference/rate,lo=Math.floor(pos),f=pos-lo;
        samples[i]=((h[lo]||0)*(1-f)+(h[lo+1]||0)*f)*reference/rate;
      }
    }
    const buffer=ctx.createBuffer(1,samples.length,rate);
    buffer.copyToChannel(samples,0);
    const node=ctx.createConvolver();node.normalize=false;node.buffer=buffer;
    return node;
  }
  function route(from,dest,scale=1,channel=0) {
    const level=gain(scale);from.connect(level,channel,0);level.connect(dest);
  }
  const mid=gain(1),side=gain(1),stereo=gain(1);
  stereo.channelCount=2;stereo.channelCountMode='explicit';stereo.channelInterpretation='speakers';
  const splitter=ctx.createChannelSplitter(2);stereo.connect(splitter);
  route(splitter,mid,.5,0);route(splitter,mid,.5,1);
  route(splitter,side,.5,0);route(splitter,side,-.5,1);

  const center=convolver(filters[0]),centerSides=convolver(filters[1]);
  mid.connect(center);mid.connect(centerSides);
  const sideOut=gain(1),sideResponse=gain(.40),directSide=ctx.createDelay(.1);
  directSide.delayTime.value=(center.buffer.length-1)/(2*rate);
  side.connect(directSide);directSide.connect(sideOut);centerSides.connect(sideOut);sideResponse.connect(sideOut);
  const stageSide=convolver(filters[2]);side.connect(stageSide);stageSide.connect(sideResponse);
  const tonal=buildTonalStage(ctx,center,sideOut,onMeter);
  const L=gain(1),R=gain(1),join=ctx.createChannelMerger(2);
  tonal.mid.connect(L);tonal.mid.connect(R);tonal.side.connect(L);route(tonal.side,R,-1);
  L.connect(join,0,0);R.connect(join,0,1);
  const contour=buildRoomContour(ctx,tonal,mid,side,directSide,onContour);
  const master=gain(.70);master.connect(ctx.destination);
  const ma=ctx.createAnalyser(),sa=ctx.createAnalyser();
  ma.fftSize=sa.fftSize=2048;mid.connect(ma);side.connect(sa);
  const mb=new Float32Array(ma.fftSize),sb=new Float32Array(sa.fftSize);
  let timer=0;
  function analyse(){
    if(audio.paused||ctx.state!=='running')return;
    ma.getFloatTimeDomainData(mb);sa.getFloatTimeDomainData(sb);
    let me=0,se=0;for(let i=0;i<mb.length;i++){me+=mb[i]*mb[i];se+=sb[i]*sb[i];}
    if(me+se<.00015)return;
    const width=Math.max(0,Math.min(1,(se/(se+me)-.1)/.3));
    sideResponse.gain.setTargetAtTime(.53-.22*width,ctx.currentTime,2);contour.width(width,ctx.currentTime);
  }
  const input=ctx.createMediaElementSource(audio);input.connect(stereo);
  tonal.select(1);
  const comparison=buildComparison(ctx,join,contour.join,master,{ready:contour.ready,select:v=>tonal.select(v)},0);
  return {tonal,contour,comparison,master,start(){if(!timer)timer=setInterval(analyse,400);},stop(){clearInterval(timer);timer=0;}};
}
