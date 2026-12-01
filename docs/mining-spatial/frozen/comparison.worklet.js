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
