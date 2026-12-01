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
