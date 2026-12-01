function kWeight(ctx,input,port=0){
  // Sample-rate-adjusted BS.1770 shelf and RLB high-pass coefficients.
  const k=Math.tan(Math.PI*1681.974450955533/ctx.sampleRate),q=.7071752369554196;
  const vh=10**(3.999843853973347/20),vb=vh**.4996667741545416,den=1+k/q+k*k;
  const shelf=ctx.createIIRFilter([(vh+vb*k/q+k*k)/den,2*(k*k-vh)/den,(vh-vb*k/q+k*k)/den],[1,2*(k*k-1)/den,(1-k/q+k*k)/den]);
  const h=Math.tan(Math.PI*38.13547087602444/ctx.sampleRate),rq=.5003270373238773,hd=1+h/rq+h*h;
  const high=ctx.createIIRFilter([1,-2,1],[1,2*(h*h-1)/hd,(1-h/rq+h*h)/hd]);
  input.connect(shelf,port);shelf.connect(high);return {shelf,high};
}
function buildComparison(ctx,input,wet,master,tonal,delayFrames){
  let mixer,mode=0,meterSession=null,sourceTrim=0;
  const wetTrim=ctx.createGain();wet.connect(wetTrim);
  let transition={start:0,end:0,from:0,to:0};
  const ready=tonal.ready.then(()=>{
    tonal.select(1);
    mixer=new AudioWorkletNode(ctx,'aligned-comparison',{numberOfInputs:2,numberOfOutputs:2,outputChannelCount:[2,2],channelCount:2,channelCountMode:'explicit',processorOptions:{delayFrames},parameterData:{blend:mode}});
    transition={start:0,end:0,from:mode,to:mode};
    input.connect(mixer,0,0);wetTrim.connect(mixer,0,1);mixer.connect(master,0);
  });
  function select(value){
    mode=value;if(!mixer)return;
    const p=mixer.parameters.get('blend'),t=ctx.currentTime;
    const last=transition;
    const now=t>=last.end?last.to:last.from+(last.to-last.from)*(t-last.start)/(last.end-last.start);
    p.cancelScheduledValues(t);
    if(ctx.state!=='running'){p.setValueAtTime(value,t);transition={start:t,end:t,from:value,to:value};return;}
    p.setValueAtTime(now,t);p.linearRampToValueAtTime(value,t+.035);
    transition={start:t,end:t+.035,from:now,to:value};
  }
  function trim(db,immediate=false){
    sourceTrim=db;const t=ctx.currentTime,g=wetTrim.gain,value=10**(db/20);
    g.cancelScheduledValues(t);
    if(immediate||ctx.state!=='running')g.setValueAtTime(value,t);
    else g.setTargetAtTime(value,t,.028);
  }
  function cancel(){
    if(!meterSession)return;
    const {a,b,node,sink}=meterSession;meterSession=null;node.port.onmessage=null;
    mixer.disconnect(a.shelf,1,0);wet.disconnect(b.shelf);
    for(const n of [a.shelf,a.high,b.shelf,b.high,node,sink])n.disconnect();
    node.port.close();
  }
  function calibrate(done){
    cancel();const a=kWeight(ctx,mixer,1),b=kWeight(ctx,wet);
    const node=new AudioWorkletNode(ctx,'paired-loudness',{numberOfInputs:2,numberOfOutputs:1,outputChannelCount:[1],channelCount:2,channelCountMode:'explicit'});
    const sink=ctx.createGain();sink.gain.value=0;
    a.high.connect(node,0,0);b.high.connect(node,0,1);node.connect(sink);sink.connect(ctx.destination);
    meterSession={a,b,node,sink};
    node.port.onmessage=e=>{
      if(meterSession?.node!==node)return;
      cancel();const db=e.data.db;
      if(Number.isFinite(db)&&Math.abs(db)<=6){trim(db);done(db);}else done(null);
    };
  }
  return {ready,select,trim,calibrate,cancel,seek(){meterSession?.node.port.postMessage('seek');},get trimDb(){return sourceTrim;}};
}

