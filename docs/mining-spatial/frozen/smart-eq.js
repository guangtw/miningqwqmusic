const curves=[
  {bus:'side',type:'peaking',hz:330,q:.82},
  {bus:'mid',type:'peaking',hz:2450,q:.85},
  {bus:'mid',type:'peaking',hz:7200,q:1.4},
  {bus:'side',type:'highshelf',hz:8900,q:.7}
];
function buildTonalStage(ctx,mid,side,onMeter=()=>{}){
  const buses={mid,side};
  const filters=curves.map(spec=>{
    const node=ctx.createBiquadFilter();
    node.type=spec.type;node.frequency.value=Math.min(spec.hz,.45*ctx.sampleRate);
    node.Q.value=spec.q;node.gain.value=0;
    try{node.gain.automationRate='k-rate';}catch{}
    buses[spec.bus].connect(node);buses[spec.bus]=node;return node;
  });
  let detector,mode=0;
  const ready=(async()=>{
    if(!ctx.audioWorklet)throw new Error('AudioWorklet unavailable');
    const localFile=location.protocol==='file:';
    const url=localFile?'data:text/javascript;charset=utf-8,'+encodeURIComponent(detectorText):
      URL.createObjectURL(new Blob([detectorText],{type:'text/javascript'}));
    try{await ctx.audioWorklet.addModule(url);}finally{if(!localFile)URL.revokeObjectURL(url);}
    detector=new AudioWorkletNode(ctx,'chorus-eq-compare',{numberOfInputs:2,numberOfOutputs:4,outputChannelCount:[1,1,1,1],channelCount:1,channelCountMode:'explicit',parameterData:{versionMix:mode}});
    mid.connect(detector,0,0);side.connect(detector,0,1);
    filters.forEach((b,i)=>detector.connect(b.gain,i));
    detector.port.onmessage=e=>{if(e.data.comparison)onMeter(e.data);};
  })();
  return {mid:buses.mid,side:buses.side,ready,
    select(value){
      mode=value;
      if(!detector)return;
      const p=detector.parameters.get('versionMix'),time=ctx.currentTime;
      // The target curve is continuous even on quick repeated toggles.
      if(time===0){p.setValueAtTime(mode,time);return;}
      p.setTargetAtTime(mode,time,.009);
    },
    reset(){detector?.port.postMessage({enable:true});}
  };
}

