class AdaptiveEqDetector extends AudioWorkletProcessor {
  constructor(){
    super();
    this.n=2**Math.round(Math.log2(sampleRate*.024));
    this.hop=Math.round(sampleRate*.022);
    this.position=0;this.untilAnalysis=this.n;this.framesUntilMeter=0;
    this.left=new Float32Array(this.n);this.side=new Float32Array(this.n);
    this.re=new Float64Array(this.n);this.im=new Float64Array(this.n);
    this.window=new Float64Array(this.n);this.rev=new Uint16Array(this.n);
    this.cos=new Float64Array(this.n/2);this.sin=new Float64Array(this.n/2);
    let sumWin=0;
    for(let i=0;i<this.n;i++){
      const w=.5-.5*Math.cos(2*Math.PI*i/this.n);
      this.window[i]=w;sumWin+=w*w;
      let r=0,x=i;for(let bit=1;bit<this.n;bit*=2){r=(r<<1)|(x&1);x>>=1;}this.rev[i]=r;
      if(i<this.n/2){const a=-2*Math.PI*i/this.n;this.cos[i]=Math.cos(a);this.sin[i]=Math.sin(a);}
    }
    this.bands=[[105,205],[230,460],[530,1100],[850,1700],[1750,3650],[3750,5750],[5800,9200],[9500,14500]].map(([lo,hi])=>({
      lo:Math.ceil(lo*this.n/sampleRate),hi:Math.min(this.n/2,Math.ceil(hi*this.n/sampleRate)),
      scale:2/(this.n*sumWin*Math.log2(hi/lo))
    }));
    this.mLevels=new Float64Array(8);this.sLevels=new Float64Array(8);
    this.current=new Float64Array(4);this.target=new Float64Array(4);
    this.active=true;this.quiet=false;
    this.port.onmessage=e=>{
      if(e.data?.enable===undefined)return;
      this.active=e.data.enable;this.position=0;this.untilAnalysis=this.n;this.framesUntilMeter=0;
      this.left.fill(0);this.side.fill(0);this.current.fill(0);this.target.fill(0);
    };
  }
  levels(ring,dest){
    const n=this.n,re=this.re,im=this.im;
    im.fill(0);
    for(let i=0;i<n;i++)re[this.rev[i]]=ring[(this.position+i)&(n-1)]*this.window[i];
    for(let size=2;size<=n;size*=2){
      const half=size>>1,step=n/size;
      for(let start=0;start<n;start+=size){
        for(let j=0;j<half;j++){
          const ia=start+j,ib=ia+half,k=j*step,c=this.cos[k],s=this.sin[k];
          const ar=re[ia],ai=im[ia],br=re[ib]*c-im[ib]*s,bi=im[ib]*c+re[ib]*s;
          re[ia]=ar+br;im[ia]=ai+bi;re[ib]=ar-br;im[ib]=ai-bi;
        }
      }
    }
    for(let i=0;i<this.bands.length;i++){
      const b=this.bands[i];let sum=0;
      for(let k=b.lo;k<b.hi;k++)sum+=re[k]*re[k]+im[k]*im[k];
      dest[i]=10*Math.log10(Math.max(1e-13,sum*b.scale));
    }
  }
  analyse(){
    this.levels(this.left,this.mLevels);this.levels(this.side,this.sLevels);
    const m=this.mLevels,s=this.sLevels;
    const peakM=Math.max(...m),peakS=Math.max(...s);
    this.quiet=Math.max(peakM,peakS)<-60;
    if(this.quiet){this.target.fill(0);return;}
    const unit=(x,a,b)=>Math.max(0,Math.min(1,(x-a)/(b-a)));
    const lowExcess=s[1]-.5*(s[0]+s[2]);
    this.target[0]=-2.6*unit(lowExcess,1.1,6.5)*unit(s[1]-m[1],-23,-7)*unit(s[1],-63,-45);
    const presence=m[4]-(.65*m[3]+.35*m[5]);
    const edge=m[6]-(.55*m[4]+.45*m[5]);
    const sharp=unit(edge,-1.7,5.3)*unit(m[6]-peakM,-22,-11)*unit(m[6],-62,-44);
    this.target[2]=-2.6*sharp;
    this.target[1]=1.7*(1-unit(presence,-3.8,2.4))*(1-sharp)*unit(m[4]-peakM,-33,-20)*unit(m[4],-64,-46);
    const tilt=s[7]-s[5];
    const airContent=unit(s[7]-peakS,-39,-25)*unit(s[7],-76,-57);
    this.target[3]=airContent*(1.45*(1-unit(tilt,-17,-8))*(1-sharp)-1.25*unit(tilt,-4.5,2));
  }
  process(inputs,outputs){
    const size=outputs[0][0].length;
    if(!this.active){for(const o of outputs)o[0].fill(0);return true;}
    const m=inputs[0]?.[0],s=inputs[1]?.[0];
    for(let i=0;i<size;i++){
      this.left[this.position]=m?m[i]:0;this.side[this.position]=s?s[i]:0;
      this.position=(this.position+1)&(this.n-1);
      if(--this.untilAnalysis===0){this.analyse();this.untilAnalysis=this.hop;}
    }
    for(let j=0;j<4;j++){
      const a=this.current[j],b=this.target[j];
      const attack=Math.abs(b)>Math.abs(a);
      let tau;
      if(this.quiet)tau=.22;
      else if(j===2)tau=attack?.022:.20;
      else if(j===0)tau=attack?.22:.75;
      else if(j===1)tau=attack?.21:.53;
      else tau=attack?.38:.88;
      const next=b+(a-b)*Math.exp(-size/(sampleRate*tau));
      this.current[j]=next;outputs[j][0].fill(next);
    }
    this.framesUntilMeter-=size;
    if(this.framesUntilMeter<=0){
      
      this.framesUntilMeter=Math.round(sampleRate*.16);
    }
    return true;
  }
}
registerProcessor('adaptive-eq-detector',AdaptiveEqDetector);

// Runs both decisions on the same spectra. The single audible bank receives their
// interpolated gains, so switching cannot double the signal or restart the FIR.
class ChorusCompareDetector extends AdaptiveEqDetector {
  static get parameterDescriptors() {
    return [{name:'versionMix', defaultValue:0, minValue:0, maxValue:1, automationRate:'k-rate'}];
  }
  constructor(){
    super();
    this.newTarget=new Float64Array(4);
    this.newGain=new Float64Array(4);
    this.messageClock=this.framesUntilMeter;
    this.resetSplit();
    const resetLegacy=this.port.onmessage;
    this.port.onmessage=e=>{resetLegacy(e);this.resetSplit();};
  }
  resetSplit(){
    this.newTarget.fill(0);this.newGain.fill(0);
    this.sideHistory=NaN;this.sideColor=NaN;this.midEdge=NaN;this.voiceBody=0;this.midFlatness=0;
    this.framesUntilMeter=0;
  }
  levels(ring,dest){
    super.levels(ring,dest);
    if(dest!==this.mLevels)return;
    // Flatness in the central sibilance band helps distinguish broadband frication
    // from a sustained whistle or a bright harmonic. It is not a vocal classifier.
    const {lo,hi}=this.bands[6];
    let power=0,logPower=0;
    for(let k=lo;k<hi;k++){
      const v=Math.max(1e-20,this.re[k]*this.re[k]+this.im[k]*this.im[k]);
      power+=v;logPower+=Math.log(v);
    }
    const count=hi-lo;
    this.midFlatness=count&&power>0?Math.exp(logPower/count)/(power/count):0;
  }
  analyse(){
    super.analyse();
    const next=this.newTarget;
    if(this.quiet){next.fill(0);this.sideHistory=NaN;this.sideColor=NaN;this.midEdge=NaN;this.voiceBody=0;return;}
    const m=this.mLevels,s=this.sLevels;
    const unit=(x,lo,hi)=>Math.max(0,Math.min(1,(x-lo)/(hi-lo)));
    const smooth=(dt,tau)=>1-Math.exp(-dt/tau);
    const dt=this.hop/sampleRate;
    const peakM=Math.max(...m),peakS=Math.max(...s);
    // Retain the existing low-mid response so the comparison isolates the high end.
    next[0]=this.target[0];
    const bodyNow=unit(Math.max(m[3],m[4]),-58,-37);
    this.voiceBody=Math.max(bodyNow,this.voiceBody*Math.exp(-dt/.18));
    const broad=unit(this.midFlatness,.025,.32);
    const confidence=(.38+.62*broad)*(.52+.48*this.voiceBody);
    const edge=m[6]-(.55*m[4]+.45*m[5]);
    if(!Number.isFinite(this.midEdge))this.midEdge=edge;
    const edgeRise=edge-this.midEdge;
    if(peakM>-60)this.midEdge+=smooth(dt,1.8)*(edge-this.midEdge);
    const shortBurst=unit(edgeRise,2,9)*unit(m[6]-peakM,-23,-10)*unit(m[6],-60,-41);
    const sharp=Math.max((-this.target[2]/2.6)*confidence,shortBurst*broad*this.voiceBody);
    const presence=m[4]-(.65*m[3]+.35*m[5]);
    next[2]=-2.6*sharp;
    next[1]=1.7*(1-unit(presence,-3.8,2.4))*(1-sharp)*unit(m[4]-peakM,-33,-20)*unit(m[4],-64,-46);
    // Only Side observations drive the air shelf, including its transient guard.
    const attackBand=Math.max(s[6],s[7]);
    if(!Number.isFinite(this.sideHistory))this.sideHistory=attackBand;
    const onset=unit(attackBand-this.sideHistory,3,12);
    this.sideHistory+=smooth(dt,.32)*(attackBand-this.sideHistory);
    const tilt=s[7]-s[5];
    const color=.55*(s[6]-s[5])+.45*tilt;
    const present=unit(attackBand-peakS,-35,-19)*unit(attackBand,-69,-49);
    if(!Number.isFinite(this.sideColor))this.sideColor=color;
    const departure=color-this.sideColor;
    if(present>.1)this.sideColor+=smooth(dt,2.4)*Math.max(-12,Math.min(12,departure));
    // A phrase that temporarily darkens can use a little air. Already-bright
    // passages keep their character; an exceptional sustained rise is eased.
    const lift=.95*(1-unit(tilt,-17,-8))+.95*unit(-departure,1.5,7.5);
    const cut=1.05*unit(tilt,-4.5,2)+.95*unit(departure,2,8);
    next[3]=present*Math.min(1.65,Math.max(-1.65,lift-cut))*(1-.82*onset);
  }
  process(inputs,outputs,parameters){
    // Advance exactly the old analysis and ballistics, sharing its FFT and gains.
    super.process(inputs,outputs);
    const size=outputs[0][0].length;
    const mix=parameters.versionMix[0];
    for(let j=0;j<4;j++){
      const a=this.newGain[j],b=this.newTarget[j],attack=Math.abs(b)>Math.abs(a);
      const tau=this.quiet?.22:
        j===2?(attack?.022:.20):j===0?(attack?.22:.75):j===1?(attack?.21:.53):(attack?.16:.56);
      this.newGain[j]=b+(a-b)*Math.exp(-size/(sampleRate*tau));
      if(mix>0)outputs[j][0].fill(this.current[j]+mix*(this.newGain[j]-this.current[j]));
    }
    if(this.messageClock<=0){
      this.port.postMessage({comparison:true,actual:Array.from(outputs,o=>o[0][0]),old:Array.from(this.current),split:Array.from(this.newGain),frame:currentFrame});
      this.messageClock=Math.round(sampleRate*.16);
    }
    this.messageClock-=size;
    return true;
  }
}
registerProcessor('chorus-eq-compare',ChorusCompareDetector);


class AlignedComparison extends AudioWorkletProcessor {
  static get parameterDescriptors(){
    return [{name:'blend',defaultValue:0,minValue:0,maxValue:1,automationRate:'a-rate'}];
  }
  constructor(options){
    super();
    const n=options.processorOptions.delayFrames;
    this.history=[new Float32Array(n),new Float32Array(n)];
    this.cursor=0;
  }
  process(inputs,outputs,parameters){
    const dry=inputs[0],wet=inputs[1],main=outputs[0],tap=outputs[1],blend=parameters.blend;
    const count=main[0].length,len=this.history[0].length,start=this.cursor;
    for(let ch=0;ch<2;ch++){
      const a=dry[ch],b=wet[ch],out=main[ch],ref=tap[ch],keep=this.history[ch];
      let pos=start;
      for(let i=0;i<count;i++){
        const d=len?keep[pos]:(a?a[i]:0),w=b?b[i]:0,t=blend.length===1?blend[0]:blend[i];
        if(len){keep[pos]=a?a[i]:0;if(++pos===len)pos=0;}
        ref[i]=d;out[i]=t===0?d:t===1?w:d+t*(w-d);
      }
    }
    if(len)this.cursor=(start+count)%len;return true;
  }
}
registerProcessor('aligned-comparison',AlignedComparison);

// The inputs have already passed through native K-weighting filters. Measure the
// paired excerpt without placing either meter in the audible path.
class PairedLoudness extends AudioWorkletProcessor {
  constructor(){
    super();this.hop=Math.round(sampleRate*.1);this.blocks=[[],[]];this.left=0;
    this.resetWindow();this.port.onmessage=()=>this.resetWindow();
  }
  resetWindow(){this.n=0;this.sum=[0,0];this.recent=[[],[]];}
  process(inputs){
    const count=inputs[0][0]?.length||128;
    for(let i=0;i<count;i++){
      for(let k=0;k<2;k++){
        const l=inputs[k][0]?.[i]||0,r=inputs[k][1]?.[i]||0;this.sum[k]+=l*l+r*r;
      }
      if(++this.n===this.hop){
        for(let k=0;k<2;k++){
          const win=this.recent[k];win.push(this.sum[k]/this.hop);if(win.length>4)win.shift();
          if(win.length===4)this.blocks[k].push((win[0]+win[1]+win[2]+win[3])*.25);
          this.sum[k]=0;
        }
        this.n=0;
        if(++this.left>=40&&this.blocks[0].length>=10){
          const loud=arr=>{
            const abs=arr.filter(e=>e>1.1724653e-7);
            if(!abs.length)return null;
            const avg=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
            const threshold=avg(abs)*.1,keep=abs.filter(e=>e>=threshold);
            return keep.length?-.691+10*Math.log10(avg(keep)):null;
          };
          const a=loud(this.blocks[0]),b=loud(this.blocks[1]);
          this.port.postMessage({db:a===null||b===null?null:a-b});return false;
        }
        if(this.left>=100){this.port.postMessage({db:null});return false;}
      }
    }
    return true;
  }
}
registerProcessor('paired-loudness',PairedLoudness);

// One control output in dB drives a native peaking filter. No audio buffering or FFT.
class BassContour extends AudioWorkletProcessor {
  constructor(){
    super();
    this.reset();
    this.port.onmessage=()=>this.reset();
  }
  reset(){
    this.fast=0;this.low=0;this.full=0;this.db=0;this.meterFrames=0;
    this.centerVoice=0;this.sideVoice=0;this.sibilance=0;this.voiceDb=0;
  }
  process(inputs,outputs){
    const band=inputs[0][0],mid=inputs[1][0],out=outputs[0][0],n=out.length;
    const voice=inputs[2][0],side=inputs[3][0],high=inputs[4][0],presence=outputs[1][0];
    let lo=0,all=0,centerEnergy=0,sideEnergy=0,highEnergy=0;
    for(let i=0;i<n;i++){
      const b=band?band[i]:0,m=mid?mid[i]:0;
      lo+=b*b;all+=m*m;
      const v=voice?voice[i]:0,s=side?side[i]:0,h=high?high[i]:0;
      centerEnergy+=v*v;sideEnergy+=s*s;highEnergy+=h*h;
    }
    const time=n/sampleRate;
    const follow=(old,value,seconds)=>old+(value-old)*(-Math.expm1(-time/seconds));
    const clamp=x=>Math.max(0,Math.min(1,x));
    const smooth=x=>{const t=clamp(x);return t*t*(3-2*t);};
    this.fast=follow(this.fast,lo/n,.024);
    this.low=follow(this.low,lo/n,.38);
    this.full=follow(this.full,all/n,.38);
    const share=this.low/(this.full+1e-10);
    const dense=smooth((share-.18)/.48);
    const absolute=smooth((this.low-.012)/.056);
    const onset=clamp((this.fast/(this.low+.000004)-1)/1.8);
    const present=smooth((this.fast-.000001)/.00010)*smooth((share-.002)/.016);
    const target=present*(1-.48*absolute)*(1.32*(1-.92*dense)+.53*onset*(1-.52*dense));
    const next=follow(this.db,target,target>this.db?.042:.17);
    for(let i=0;i<n;i++)out[i]=this.db+(next-this.db)*(i+1)/n;
    this.db=next;
    this.centerVoice=follow(this.centerVoice,centerEnergy/n,.14);
    this.sideVoice=follow(this.sideVoice,sideEnergy/n,.14);
    this.sibilance=follow(this.sibilance,highEnergy/n,.042);
    const centered=this.centerVoice/(this.centerVoice+this.sideVoice+1e-12);
    const active=smooth((this.centerVoice-.000010)/.00045);
    const clear=smooth((centered-.53)/.34);
    const bright=this.sibilance/(this.centerVoice+.000015);
    const voiceTarget=.93*active*clear*(1-smooth((bright-.095)/.50));
    const nextVoice=follow(this.voiceDb,voiceTarget,voiceTarget>this.voiceDb?.13:.055);
    for(let i=0;i<n;i++)presence[i]=this.voiceDb+(nextVoice-this.voiceDb)*(i+1)/n;
    this.voiceDb=nextVoice;
    this.meterFrames+=n;
    if(this.meterFrames>=sampleRate*.20){this.meterFrames=0;this.port.postMessage([next,nextVoice]);}
    return true;
  }
}
registerProcessor('bass-contour',BassContour);
