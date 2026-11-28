import { Buffer } from 'node:buffer';
import { McpServer } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { z } from 'zod';
import * as catalog from '../src/data/voices';
import { STUDIO_HTML } from './studioUi';
import { buildStyleInstruction, selectTtsModel } from '../src/utils/speechLogic';

interface Env { GEMINI_API_KEY?: string; AUDIO_KV: KVNamespace }
const voice = z.enum(catalog.VOICE_PRESETS.map(v => v.id) as [string,...string[]]);
const speech = z.object({
  script: z.string().trim().min(1).max(3500), voice: voice.default('ethan'),
  language: z.enum(['en','hi','bilingual']).optional(),
  style: z.string().max(500).optional(), emotion: z.string().max(100).optional(),
  speed: z.number().min(0.5).max(2).default(1),
  modelTier: z.enum(['standard','expressive']).default('standard'),
  pitchRegister: z.enum(['deep','balanced','bright']).optional(),
  emotionIntensity: z.enum(['subtle','natural','dramatic']).optional()
});
type Speech = z.infer<typeof speech>;
function wav(data: Buffer, mime: string) {
  if (data.length > 44 && data.toString('ascii',0,4)==='RIFF' && data.toString('ascii',8,12)==='WAVE') return data;
  if (!/^audio\/(L16|pcm|raw)\b/i.test(mime) || !data.length || data.length%2) throw Error('Gemini returned an unsupported audio format.');
  const rate = Number(/rate=(\d+)/i.exec(mime)?.[1] || 24000);
  const h=Buffer.alloc(44);
  h.write('RIFF'); h.writeUInt32LE(data.length+36,4); h.write('WAVEfmt ',8);
  h.writeUInt32LE(16,16); h.writeUInt16LE(1,20); h.writeUInt16LE(1,22);
  h.writeUInt32LE(rate,24); h.writeUInt32LE(rate*2,28); h.writeUInt16LE(2,32);
  h.writeUInt16LE(16,34); h.write('data',36); h.writeUInt32LE(data.length,40);
  return Buffer.concat([h,data]);
}
async function synthesize(env: Env, args: Speech) {
  if (!env.GEMINI_API_KEY) throw Error('Set the Cloudflare GEMINI_API_KEY secret to enable generation.');
  const persona=catalog.VOICE_PRESETS.find(v=>v.id===args.voice)!;
  const style=buildStyleInstruction({...args,language:args.language ?? persona.sampleLanguage,stylePrompt:[persona.defaultStyle, persona.accent,args.style].filter(Boolean).join('. '),emotionHint:args.emotion});
  const model=selectTtsModel({mode:'single',modelTier:args.modelTier,text:args.script});
  const res=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent',{
    method:'POST', headers:{'Content-Type':'application/json','x-goog-api-key':env.GEMINI_API_KEY},
    body:JSON.stringify({contents:[{role:'user',parts:[{text:args.script,speechMetadata:{style}}]}],
      generationConfig:{responseModalities:['AUDIO'],speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:persona.baseVoice}}}}})
  });
  if (!res.ok) throw Error(res.status===429?'Gemini quota reached. Retry when your quota resets.':[401,403].includes(res.status)?'Gemini rejected the credential. Check API permissions and project access.':'Gemini generation failed (HTTP '+res.status+').');
  const payload=await res.json() as {candidates?:{content?:{parts?:{inlineData?:{data:string;mimeType:string}}[]}}[]};
  const audio=payload.candidates?.[0]?.content?.parts?.find(p=>p.inlineData)?.inlineData;
  if (!audio) throw Error('Gemini returned no audio.');
  return wav(Buffer.from(audio.data,'base64'),audio.mimeType);
}
function server(env:Env, origin:string) {
  const mcp=new McpServer({name:'swara-studio',version:'1.0.0'});
  mcp.registerTool('list_voices',{description:'List Swara voices, accents, tone presets, templates and performance cues.',inputSchema:z.object({})},async()=>({content:[{type:'text',text:JSON.stringify(catalog)}]}));
  mcp.registerTool('generate_voiceover',{description:'Generate a voiceover and return a WAV link valid for 24 hours.',inputSchema:speech},async args=>{
    try {
      const audio=await synthesize(env,args);
      if(audio.length>25*1024*1024) throw Error('Audio exceeds the KV limit. Shorten the script.');
      const id=crypto.randomUUID();
      await env.AUDIO_KV.put(id,audio,{expirationTtl:86400});
      return {content:[{type:'text',text:origin+'/audio/'+id+'.wav'}]};
    } catch(e) {return {isError:true,content:[{type:'text',text:e instanceof Error?e.message:'Voice generation failed.'}]};}
  });
  mcp.registerTool('generate_dialogue',{
    description:'Render up to six Swara voices in turn order as a single WAV.',
    inputSchema:z.object({turns:z.array(speech).min(2).max(12)})
  },async ({turns})=>{
    try {
      if(new Set(turns.map(t=>t.voice)).size>6 || turns.reduce((n,t)=>n+t.script.length,0)>3500)
        throw Error('Use up to six voices and 3500 characters per scene.');
      const chunks:Buffer[]=[];
      let total=0;
      for(const turn of turns) {
        const clip=await synthesize(env,turn);
        let pcm:Buffer|undefined;
        let formatOK=false;
        for(let pos=12;pos+8<=clip.length;){
          const type=clip.toString('ascii',pos,pos+4);
          const size=clip.readUInt32LE(pos+4);
          const start=pos+8;
          if(start+size>clip.length) break;
          if(type==='fmt ' && size>=16) formatOK=clip.readUInt16LE(start)===1 && clip.readUInt16LE(start+2)===1 && clip.readUInt32LE(start+4)===24000 && clip.readUInt16LE(start+14)===16;
          if(type==='data') pcm=clip.subarray(start,start+size);
          pos=start+size+(size%2);
        }
        if(!formatOK || !pcm?.length) throw Error('Dialogue requires 24 kHz mono PCM.');
        total+=pcm.length;
        if(total+44>25*1024*1024) throw Error('Scene exceeds KV size limit.');
        chunks.push(pcm);
      }
      const id=crypto.randomUUID();
      await env.AUDIO_KV.put(id,wav(Buffer.concat(chunks),'audio/L16;rate=24000'),{expirationTtl:86400});
      return {content:[{type:'text',text:origin+'/audio/'+id+'.wav'}]};
    } catch(e) {return {isError:true,content:[{type:'text',text:e instanceof Error?e.message:'Dialogue generation failed.'}]};}
  });
  return mcp;
}
export default {
  async fetch(request,env,ctx) {
    const url=new URL(request.url);
    if(url.pathname==='/' && request.method==='GET') {
      return new Response(STUDIO_HTML,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
    }
    if(url.pathname==='/api/health' && request.method==='GET') {
      return Response.json({ok:true,service:'Swara Studio',runtime:'Cloudflare Workers',hasKey:Boolean(env.GEMINI_API_KEY?.trim()),storage:Boolean(env.AUDIO_KV),mcpEndpoint:url.origin+'/mcp',voiceCount:catalog.VOICE_PRESETS.length},{headers:{'Cache-Control':'no-store'}});
    }
    if(url.pathname==='/api/voices' && request.method==='GET') {
      return Response.json({count:catalog.VOICE_PRESETS.length,voices:catalog.VOICE_PRESETS.map(v=>({id:v.id,name:v.name,roleTitle:v.roleTitle,language:v.language,category:v.category,accent:v.accent,description:v.description}))},{headers:{'Cache-Control':'public, max-age=300'}});
    }
    if(url.pathname==='/api/tts/generate') {
      if(request.method!=='POST') return new Response('Method not allowed',{status:405,headers:{'Allow':'POST'}});
      try {
        const input=speech.safeParse(await request.json());
        if(!input.success) return Response.json({ok:false,error:'Invalid voiceover request. Check script length, voice and options.'},{status:400});
        const audio=await synthesize(env,input.data);
        if(audio.length>25*1024*1024) return Response.json({ok:false,error:'Generated audio exceeds storage size limit. Shorten the script.'},{status:413});
        const id=crypto.randomUUID();
        await env.AUDIO_KV.put(id,audio,{expirationTtl:86400});
        const voicePreset=catalog.VOICE_PRESETS.find(v=>v.id===input.data.voice);
        return Response.json({ok:true,clipId:id,audioUrl:url.origin+'/audio/'+id+'.wav',voiceName:voicePreset?.name||input.data.voice,format:'wav',expiresInSeconds:86400},{headers:{'Cache-Control':'no-store'}});
      } catch(e) {
        const message=e instanceof Error?e.message:'Voice generation failed.';
        const status=message.includes('quota')?429:message.includes('API_KEY')||message.includes('credential')?503:502;
        return Response.json({ok:false,error:message},{status,headers:{'Cache-Control':'no-store'}});
      }
    }
    if(url.pathname==='/mcp' && request.method==='GET' && request.headers.get('accept')?.includes('text/html') && !request.headers.get('accept')?.includes('text/event-stream')) return Response.redirect(url.origin+'/',302);
    if(url.pathname==='/mcp') return createMcpHandler(()=>server(env,url.origin))(request,env,ctx);
    const match=/^\/audio\/([a-f0-9-]{36})\.wav$/.exec(url.pathname);
    if(!match) return new Response('Not found',{status:404});
    const headers={'Access-Control-Allow-Origin':'*','Content-Type':'audio/wav','Content-Disposition':'inline; filename="swara-voiceover.wav"','Cache-Control':'no-store'};
    if(request.method==='OPTIONS') return new Response(null,{headers});
    if(!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405});
    const audio=await env.AUDIO_KV.get(match[1],'arrayBuffer');
    if(!audio) return new Response('Clip expired or unavailable',{status:404,headers:{'Access-Control-Allow-Origin':'*','Cache-Control':'no-store'}});
    return new Response(request.method==='HEAD'?null:audio,{headers:{...headers,'Content-Length':String(audio.byteLength)}});
  }
} satisfies ExportedHandler<Env>;
