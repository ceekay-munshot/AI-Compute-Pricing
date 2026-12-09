import { useState, useRef, useCallback, useEffect, useMemo, Fragment, createContext, useContext } from "react";
import { BarChart, Bar, LineChart, Line, ComposedChart, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell, PieChart, Pie, CartesianGrid, Legend } from "recharts";
import { buildXlsx, downloadXlsx } from "./xlsx-export.js";
import { buildGPUPricingWorkbook, gpuWorkbookFilename } from "./gpu-xlsx-report.js";
import { resilienceSignal, LOW_PRICED_COVERAGE } from "./gpu-resilience.js";

/* The hard-coded April-2026 `LIVE` fixture that used to sit here was removed.
   It held invented-looking OpenRouter, Radar, bots and SEC-filing figures for
   tabs this dashboard does not have, reached nothing on screen, and was exactly
   the sort of leftover that gets wired back up by mistake. Every figure here is
   fetched at runtime. */

/* ─── colours ───────────────────────────────────────────── */
const PROV_C={google:"#10b981",openai:"#3b82f6","x-ai":"#8b5cf6",anthropic:"#f59e0b",meta:"#ef4444","meta-llama":"#ef4444",deepseek:"#06b6d4",other:"#9ca3af"};
const pc=p=>PROV_C[(p||"").toLowerCase()]||PROV_C.other;
const fmt=v=>v>=1e12?(v/1e12).toFixed(1)+"T":v>=1e9?Math.round(v/1e9)+"B":Math.round(v/1e6)+"M";
const growthColor=v=>{const n=parseFloat(v);return n>0?"#10b981":n<0?"#ef4444":"#6b7280";};

/* ─── shared atoms ──────────────────────────────────────── */
const S={
  card:{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:12,padding:16},
  lbl:{fontSize:10,textTransform:"uppercase",letterSpacing:".07em",color:"#6b7280",fontWeight:600},
};

function Spin({size=11,color="#3b82f6"}){
  return(
    <svg width={size} height={size} viewBox="0 0 12 12" style={{display:"inline-block",verticalAlign:"middle"}}>
      <circle cx="6" cy="6" r="5" fill="none" stroke={color} strokeWidth="2" strokeDasharray="20 5" strokeLinecap="round">
        <animateTransform attributeName="transform" type="rotate" from="0 6 6" to="360 6 6" dur="0.75s" repeatCount="indefinite"/>
      </circle>
    </svg>
  );
}

function Shimmer({rows=5}){
  return(
    <div>
      <style>{`@keyframes sh{0%{background-position:200% 0}100%{background-position:-200% 0}}`}</style>
      {Array.from({length:rows}).map((_,i)=>(
        <div key={i} style={{height:13,borderRadius:5,marginBottom:10,background:"linear-gradient(90deg,#f3f4f6 25%,#e5e7eb 50%,#f3f4f6 75%)",backgroundSize:"200% 100%",animation:"sh 1.3s infinite",width:[100,72,88,60,78][i%5]+"%"}}/>
      ))}
    </div>
  );
}

function LiveDot({live,ts}){
  return(
    <span style={{display:"inline-flex",alignItems:"center",gap:4}}>
      <span style={{width:7,height:7,borderRadius:"50%",background:live?"#10b981":"#d1d5db",flexShrink:0,display:"inline-block"}}/>
      {ts&&<span style={{fontSize:10,color:"#9ca3af"}}>{ts.toLocaleTimeString()}</span>}
    </span>
  );
}

function Pill({text,bg,color}){
  return <span style={{fontSize:10,padding:"2px 8px",borderRadius:4,fontWeight:600,background:bg,color}}>{text}</span>;
}

function KBox({label,value,sub,bg,fg}){
  return(
    <div style={{flex:1,background:bg,borderRadius:8,padding:"10px 14px"}}>
      <div style={{...S.lbl,color:fg}}>{label}</div>
      <div style={{fontSize:22,fontWeight:700,color:"#111827",marginTop:3,lineHeight:1}}>{value||"—"}</div>
      {sub&&<div style={{fontSize:11,color:"#6b7280",marginTop:3}}>{sub}</div>}
    </div>
  );
}

function RBtn({busy,onClick,label="↻  Refresh"}){
  const[pressed,setPressed]=useState(false);
  function handleClick(e){
    setPressed(true);
    setTimeout(()=>setPressed(false),180);
    onClick&&onClick(e);
  }
  return(
    <button onClick={handleClick} disabled={busy}
      style={{display:"inline-flex",alignItems:"center",gap:6,fontSize:12,padding:"6px 14px",border:"0.5px solid "+(busy?"#e5e7eb":"#d1d5db"),borderRadius:8,background:busy?"#f9fafb":"#fff",color:busy?"#9ca3af":"#374151",cursor:busy?"wait":"pointer",fontFamily:"inherit",fontWeight:500,transform:pressed?"scale(0.96)":"scale(1)",transition:"transform .12s ease, background .15s, color .15s"}}>
      {busy?<><Spin size={10}/> Fetching…</>:label}
    </button>
  );
}

/* ─── usePanel ───────────────────────────────────────────── */
function usePanel(seedData,fetcher){
  const[data,setData]=useState(seedData);
  const[busy,setBusy]=useState(false);
  const[ts,  setTs  ]=useState(new Date()); // seeded with now — live fetch will update
  const[live,setLive]=useState(false);      // false until real /api/* responds

  const refresh=useCallback(async()=>{
    setBusy(true);
    try{
      const d=await fetcher();
      setData(d); setLive(true);
    }catch(_){
      setLive(false); // keep current data, just mark not-live
    }finally{
      setTs(new Date()); setBusy(false);
    }
  },[fetcher]);

  return{data,busy,ts,live,refresh};
}

/* The four /api fetchers that used to live here — fetchOR, fetchRadar,
   fetchTrends, fetchFiling, with their timedFetch/TIMEOUT helper — were
   removed. Nothing called them, and three pointed at endpoints this repo does
   not deploy (/api/radar, /api/trends, /api/google-filings). They are still in
   google-dash, which has the tabs that use them. */

/* ═══════════════════════════════════════════════════════
   FILING ANCHOR ROW
═══════════════════════════════════════════════════════ */
// "A", "A and B", "A, B and C" — how the Pricing / Share notes name providers.
function joinNames(names){
  return names.length<3?names.join(" and "):names.slice(0,-1).join(", ")+" and "+names[names.length-1];
}

// What a market share on the Pricing / Share block is a share OF, and which
// captured days it leaves out — with its trailing separator, for the caveat
// strip. Shared by the partial and the full view so the two cannot describe
// the same number differently.
/* What a share on this page is measured over.
   This was gated on basis.depth, which only ever exists on the DAILY measure —
   the weekly provider series is provider-level and publishes depth null by
   design. So the moment the share moved onto that series the note vanished
   entirely, and the numbers changed meaning with nothing on screen saying so.
   The sentence was hardcoded to the daily measure too, and would have been
   describing a measure no longer in force. Both come from the server now, which
   is the only thing that knows which measure it used. */
function quarterCoverage(q,basis){
  if(!q)return null;
  if(basis&&basis.measure==="provider-weekly")
    return q.shareWeeks?q.shareWeeks+" week"+(q.shareWeeks===1?"":"s")+" in "+q.quarter:null;
  return q.shareDays?q.shareDays+" in "+q.quarter:null;
}

function ShareBasisNote({ basis, days }){
  if(!basis||!basis.measureNote) return null;
  const x=basis.excludedDays||{};
  const parts=[
    x.backfill?x.backfill+" gap-fill "+(x.backfill===1?"copy":"copies")+" of a later capture":null,
    x.notModelRanking?x.notModelRanking+" whose list is not a model ranking (most rows name no model maker)":null,
    x.appNamed?x.appNamed+" listing apps rather than models":null,
    x.incompleteRanking?x.incompleteRanking+" whose ranking has ranks missing":null,
    x.variantFiltered?x.variantFiltered+" counting paid traffic only, which the earlier days do not":null,
  ].filter(Boolean);
  const onWeekly=basis.measure==="provider-weekly";
  return(
    <>
      <span>
        <b style={{color:"#374151"}}>Share:</b> {basis.measureNote}
        {onWeekly
          ? (days?" ("+days+")":basis.weeks?" Averaged over "+basis.weeks+" week"+(basis.weeks===1?"":"s")+" of the quarter.":null)
          : (days?" ("+days+" counted days)":null)}
        {basis.fallback?" The weekly series could not be read ("+(basis.fallbackReason||"reason unavailable")+"), so the daily captures stood in.":null}
        {parts.length?" Of all captured days, not counted: "+joinNames(parts)+".":null}
      </span>
      <span>·</span>
    </>
  );
}

/* What the share figures on this block MEAN, said above them rather than only
   in the caveat strip at the foot.
   The measure moved from the top-N daily captures to OpenRouter's weekly
   provider series: all traffic including free tiers, and a share of the whole
   marketplace rather than of the top N. Every level on screen is lower than it
   was and they no longer sum to 100%. A reader can see a break in a series; a
   reader cannot see a redefinition, so it is named where the numbers are.
   Shared by the partial and the full view so neither can describe the same
   number differently. */
function ShareMeasureStrip({ basis }){
  if(!basis||!basis.measureLabel) return null;
  const onWeekly=basis.measure==="provider-weekly";
  return(
    <div style={{fontSize:11,color:"#6b7280",marginTop:-4,marginBottom:8,lineHeight:1.5}} title={basis.measureNote||undefined}>
      <b style={{color:"#374151"}}>Share measured as:</b> {basis.measureLabel}
      {onWeekly&&" — a change of measure from the top-N daily captures this block read before. A level here is a share of the whole marketplace, so it is lower than the top-N figure was, and the levels do not sum to 100%."}
      {basis.fallback&&" The weekly series could not be read on this load, so the daily captures stood in."}
    </div>
  );
}

// How a level on this block should be read aloud, for the callout chips, in
// the fewest words that still name the measure. The full sentence is in
// ShareMeasureStrip above and ShareBasisNote below.
function shareOfPhrase(basis){
  if(basis&&basis.measure==="provider-weekly") return "of all OpenRouter tokens, free included";
  if(basis&&basis.depth) return "of the top "+basis.depth+" models' tokens";
  return "of ranked tokens";
}

function PricingSharePartialView({ header, quarter, basis }){
  const rows=(quarter.rows||[]).filter(r=>typeof r.priceQoq==="number"&&typeof r.shareAvg==="number");
  // Providers whose price change the matrix refused, for EITHER reason: the
  // source changed what it reports, or too few models were priced in both
  // quarters to compare like for like. Their share is real, so they stay in
  // the table; they have no price change, so they stay off the chart — and are
  // named, instead of vanishing. Filtering on priceMeasureChanged alone used
  // to drop the too-few-matched case out of all three.
  const refusedRows=(quarter.rows||[]).filter(r=>r.priceRefused&&typeof r.shareAvg==="number");
  const W=520,H=360,pL=44,pR=18,pT=22,pB=32;
  const xMax=Math.max(5,...rows.map(r=>Math.abs(r.priceQoq*100)))*1.15;
  const yMax=Math.max(5,...rows.map(r=>r.shareAvg))*1.12;
  const sx=(v)=>pL+((v+xMax)/(2*xMax))*(W-pL-pR);
  const sy=(v)=>H-pB-(v/yMax)*(H-pT-pB);
  const x0=sx(0);

  // Dot color: bias by price direction only (no share-QoQ regime available)
  const dotColor=(pq)=>pq<=-0.02?"#2563eb":pq>=0.02?"#dc2626":"#6b7280";

  // Smart label placement (flip + vertical stacking) — same logic as full view
  const dotData=rows.map(r=>({
    slug:r.slug,label:r.label,color:dotColor(r.priceQoq),
    x:sx(r.priceQoq*100),y:sy(r.shareAvg),
  }));
  const placed=[];
  [...dotData].sort((a,b)=>a.y-b.y).forEach(d=>{
    const flipLeft=d.x>W*0.6;
    const lAnchor=flipLeft?"end":"start";
    const lx=flipLeft?d.x-7:d.x+7;
    const lw=Math.max(36,d.label.length*5.8);
    let dy=3;
    for(let i=0;i<6;i++){
      const ly=d.y+dy;
      const collides=placed.some(p=>{
        if(Math.abs(p.ly-ly)>11) return false;
        const pLe=p.lAnchor==="end"?p.lx-p.lw:p.lx;
        const pRi=p.lAnchor==="end"?p.lx:p.lx+p.lw;
        const dLe=flipLeft?lx-lw:lx;
        const dRi=flipLeft?lx:lx+lw;
        return !(dRi<pLe-3||dLe>pRi+3);
      });
      if(!collides) break;
      dy+=12;
    }
    placed.push({...d,lx,ly:d.y+dy,lAnchor,lw});
  });

  // Sort table by current share descending so the dominant provider reads first
  const tableRows=[...rows,...refusedRows].sort((a,b)=>b.shareAvg-a.shareAvg);
  const biggestCut=[...rows].filter(r=>r.priceQoq<0).sort((a,b)=>a.priceQoq-b.priceQoq)[0];
  const biggestUp=[...rows].filter(r=>r.priceQoq>0).sort((a,b)=>b.priceQoq-a.priceQoq)[0];
  // Share needs no price change: a refused provider can hold the largest share.
  const topShare=tableRows[0];

  return(
    <div style={{marginBottom:16}}>
      {header}
      <div style={{fontSize:11,color:"#6b7280",marginBottom:8}}>
        Quarter: <b style={{color:"#111827",fontFamily:"monospace"}}>{quarter.quarter}</b>
        {quarter.partial&&<span style={{marginLeft:5,fontSize:9,background:"#ecfeff",color:"#0e7490",padding:"1px 5px",borderRadius:3,fontWeight:600}}>QTD</span>}
        <span style={{color:"#9ca3af"}}> · {tableRows.length} providers · partial view</span>
      </div>
      <ShareMeasureStrip basis={basis}/>
      {/* Explanation banner */}
      <div style={{background:"#fffbeb",border:"0.5px solid #fde68a",borderRadius:8,padding:"8px 12px",marginBottom:12,fontSize:11,color:"#78350f",lineHeight:1.45}}>
        <b>Share QoQ pending.</b> No quarter yet pairs a computed price change with a share change against the quarter before, so the full read-through can't be drawn. Showing Price QoQ vs <i>current</i> share % instead — the full view returns automatically once one does.
      </div>
      {refusedRows.length>0&&(
        <div style={{fontSize:11,color:"#92400e",marginTop:-4,marginBottom:8,lineHeight:1.5}}>
          {(() => {
            // Two refusals reach here, not one. Saying "the source changed how it
            // reports its prices" about a provider actually refused for too few
            // matched models states a cause that did not happen. The main view
            // splits these; this fallback view did not.
            const meas=refusedRows.filter(r=>r.priceRefusedKind!=="too_few_matched");
            const few=refusedRows.filter(r=>r.priceRefusedKind==="too_few_matched");
            const parts=[];
            if(meas.length) parts.push(joinNames(meas.map(r=>r.label))+" "+(meas.length===1?"is":"are")+" left off the chart: the source changed how it reports "+(meas.length===1?"its":"their")+" prices between these quarters, so "+(meas.length===1?"its":"their")+" price change is not computed.");
            if(few.length) parts.push(joinNames(few.map(r=>r.label))+" "+(few.length===1?"is":"are")+" left off the chart: too few of "+(few.length===1?"its":"their")+" models were priced in both quarters to compare like for like.");
            return parts.join(" ");
          })()}
        </div>
      )}
      {/* Callouts limited to what's computable from a single quarter */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(210px,1fr))",gap:8,marginBottom:12}}>
        {biggestCut&&<div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"8px 10px"}}>
          <div style={{fontSize:9,textTransform:"uppercase",letterSpacing:".07em",fontWeight:700,color:"#7c3aed"}}>Biggest price cut</div>
          <div style={{fontSize:13,fontWeight:700,color:"#111827",marginTop:2}}>{biggestCut.label}</div>
          <div style={{fontSize:10,color:"#6b7280",marginTop:2,lineHeight:1.4}}>{biggestCut.priceQoqLabel} input · current share {biggestCut.shareAvgLabel}</div>
        </div>}
        {biggestUp&&<div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"8px 10px"}}>
          <div style={{fontSize:9,textTransform:"uppercase",letterSpacing:".07em",fontWeight:700,color:"#7c3aed"}}>Biggest price increase</div>
          <div style={{fontSize:13,fontWeight:700,color:"#111827",marginTop:2}}>{biggestUp.label}</div>
          <div style={{fontSize:10,color:"#6b7280",marginTop:2,lineHeight:1.4}}>{biggestUp.priceQoqLabel} input · current share {biggestUp.shareAvgLabel}</div>
        </div>}
        {topShare&&<div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"8px 10px"}}>
          <div style={{fontSize:9,textTransform:"uppercase",letterSpacing:".07em",fontWeight:700,color:"#7c3aed"}}>Largest share holder</div>
          <div style={{fontSize:13,fontWeight:700,color:"#111827",marginTop:2}}>{topShare.label}</div>
          <div style={{fontSize:10,color:"#6b7280",marginTop:2,lineHeight:1.4}} title={(basis&&basis.measureNote)||undefined}>{topShare.shareAvgLabel} {shareOfPhrase(basis)} · price {topShare.priceQoqLabel}</div>
        </div>}
      </div>
      <div style={{display:"grid",gridTemplateColumns:"minmax(360px,1fr) minmax(420px,2fr)",gap:10}}>
        <div style={{...S.card,padding:"10px 12px 10px",display:"flex",flexDirection:"column"}}>
          <div style={{fontSize:10,color:"#6b7280",marginBottom:6,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <span style={{fontWeight:600,color:"#374151"}}>Price QoQ vs Current Share</span>
            <span style={{fontSize:9,color:"#9ca3af"}}>x: price % · y: share %</span>
          </div>
          <svg viewBox={"0 0 "+W+" "+H} style={{display:"block",width:"100%",aspectRatio:`${W} / ${H}`,overflow:"visible"}}>
            {/* Left half (price cut) — gentle blue tint; right half (price up) — gentle red tint */}
            <rect x={pL} y={pT} width={x0-pL} height={H-pT-pB} fill="#eff6ff" opacity="0.6"/>
            <rect x={x0} y={pT} width={W-pR-x0} height={H-pT-pB} fill="#fef2f2" opacity="0.5"/>
            {/* Axes */}
            <line x1={pL} y1={H-pB} x2={W-pR} y2={H-pB} stroke="#9ca3af" strokeWidth="0.5"/>
            <line x1={x0} y1={pT} x2={x0} y2={H-pB} stroke="#9ca3af" strokeWidth="0.5"/>
            {/* Price axis labels */}
            <text x={pL} y={H-pB+14} fontSize="9" fill="#6b7280">−{xMax.toFixed(0)}%</text>
            <text x={W-pR} y={H-pB+14} fontSize="9" fill="#6b7280" textAnchor="end">+{xMax.toFixed(0)}%</text>
            {/* Share axis labels — absolute percentage, 0 at bottom, yMax at top */}
            <text x={pL-4} y={pT+4} fontSize="9" fill="#6b7280" textAnchor="end">{yMax.toFixed(0)}%</text>
            <text x={pL-4} y={H-pB+2} fontSize="9" fill="#6b7280" textAnchor="end">0%</text>
            {/* Corner hints — price direction only */}
            <text x={pL+4}    y={pT+10} fontSize="8" fill="#2563eb" fontWeight="600">price cut</text>
            <text x={W-pR-4}  y={pT+10} fontSize="8" fill="#dc2626" fontWeight="600" textAnchor="end">price up</text>
            {/* Dots */}
            {placed.map(p=>(
              <g key={p.slug}>
                <circle cx={p.x} cy={p.y} r="4.5" fill={p.color} stroke="#fff" strokeWidth="1"/>
                <text x={p.lx} y={p.ly} fontSize="10" fill="#111827" fontWeight="600" textAnchor={p.lAnchor}>{p.label}</text>
              </g>
            ))}
          </svg>
          <div style={{marginTop:"auto",paddingTop:12}}>
            <div style={{fontSize:9,textTransform:"uppercase",letterSpacing:".07em",fontWeight:700,color:"#9ca3af",marginBottom:6}}>How to read the dot</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"6px 12px",fontSize:10.5,color:"#374151",lineHeight:1.4}}>
              <div style={{display:"flex",alignItems:"flex-start",gap:6}}><span style={{width:8,height:8,borderRadius:"50%",background:"#2563eb",marginTop:4,flexShrink:0}}/><span><b style={{color:"#111827"}}>Price cut</b><br/><span style={{color:"#6b7280"}}>QoQ ≤ −2%</span></span></div>
              <div style={{display:"flex",alignItems:"flex-start",gap:6}}><span style={{width:8,height:8,borderRadius:"50%",background:"#dc2626",marginTop:4,flexShrink:0}}/><span><b style={{color:"#111827"}}>Price up</b><br/><span style={{color:"#6b7280"}}>QoQ ≥ +2%</span></span></div>
              <div style={{display:"flex",alignItems:"flex-start",gap:6}}><span style={{width:8,height:8,borderRadius:"50%",background:"#6b7280",marginTop:4,flexShrink:0}}/><span><b style={{color:"#111827"}}>Price held</b><br/><span style={{color:"#6b7280"}}>|QoQ| &lt; 2%</span></span></div>
              <div style={{display:"flex",alignItems:"flex-start",gap:6}}><span style={{width:8,height:8,borderRadius:"50%",background:"transparent",border:"1px dashed #9ca3af",marginTop:4,flexShrink:0}}/><span><b style={{color:"#111827"}}>Y = current %</b><br/><span style={{color:"#6b7280"}}>not a QoQ delta</span></span></div>
            </div>
          </div>
        </div>
        <div style={{...S.card,padding:0,overflow:"auto"}}>
          <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
            <thead>
              <tr>
                {["Provider","Avg Price /1M","Price QoQ","Current Share"].map(h=>(
                  <th key={h} title={h==="Current Share"?((basis&&basis.measureNote)||undefined):undefined}
                      style={{...S.lbl,textAlign:"left",padding:"8px 10px",borderBottom:"1px solid #f3f4f6",background:"#fafafa"}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tableRows.map(r=>(
                <tr key={r.slug}>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontWeight:600,color:"#111827",whiteSpace:"nowrap"}}>
                    <span style={{display:"inline-block",width:8,height:8,borderRadius:"50%",background:dotColor(r.priceQoq),marginRight:6,verticalAlign:"middle"}}/>
                    {r.label}
                  </td>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",color:"#111827"}}>{r.avgLabel}</td>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",fontWeight:600,color:r.priceQoq>0?"#dc2626":r.priceQoq<0?"#059669":"#6b7280"}}
                      title={r.priceRefused?(r.priceQoqReason||undefined):undefined}>{r.priceRefused?refusalTag(r.priceRefusedKind):r.priceQoqLabel}</td>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",color:"#111827"}}>{r.shareAvgLabel}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div style={{display:"flex",flexWrap:"wrap",gap:"4px 10px",fontSize:10,color:"#6b7280",marginTop:8,lineHeight:1.5}}>
        <span><b style={{color:"#374151"}}>Scope:</b> partial view — Price QoQ shown, Share QoQ unavailable until a comparable prior quarter exists</span>
        <span>·</span>
        <ShareBasisNote basis={basis} days={quarterCoverage(quarter,basis)||""}/>
        <span><b style={{color:"#374151"}}>Sources:</b> pricepertoken provider pricing history + OpenRouter snapshots</span>
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════
   PRICING / SHARE SIGNALS — Analytical read-through

   Joins /api/provider-pricing-matrix (quarterly provider avg $/1M +
   priceQoq) with canonical KV OpenRouter snapshots (provider token
   share, averaged by quarter). Renders top callouts for the latest
   comparable quarter, a per-provider signal table, and a compact
   quadrant scatter (native SVG — no recharts scatter in bundle).

   Honesty: directional ecosystem read-through, not a causal claim.
   Only providers observed in BOTH dimensions in the quarter appear.
═══════════════════════════════════════════════════════ */
function PricingShareSignalBlock(){
  const[state,setState]=useState({phase:"loading",data:null,error:null});
  const {dataTick}=useContext(DataRefreshContext);
  const loaded=useRef(false); // true once real figures are on screen
  const health=useUpdateHealth(); // see AUTO-REFRESH
  useEffect(()=>{
    let cancelled=false;
    const background=loaded.current; // see AUTO-REFRESH
    fetch("/api/pricing-share-signal",{cache:background?"no-cache":"default"})
      .then(r=>r.json())
      .then(d=>{ if(cancelled) return;
        if(!d.success){ health.fail(); if(!background) setState({phase:"error",data:null,error:d.error||"Unknown error"}); }
        else { loaded.current=true; setState({phase:"ready",data:d,error:null}); health.ok(); }
      })
      .catch(e=>{ if(cancelled) return; health.fail(); if(!background) setState({phase:"error",data:null,error:e.message}); });
    return ()=>{cancelled=true;};
  },[dataTick]);

  /* Regime-to-color: green=favorable pricing-power, amber=neutral/ok, red=weak/anomaly */
  const regimeColor=(priceReg,shareReg)=>{
    if(priceReg==="hold"&&shareReg==="gain") return "#059669";  // pricing power
    if(priceReg==="up"  &&shareReg==="gain") return "#059669";  // strong pricing power
    if(priceReg==="cut" &&shareReg==="gain") return "#2563eb";  // effective cut
    if(priceReg==="up"  &&shareReg==="loss") return "#dc2626";  // weak position
    if(priceReg==="cut" &&shareReg==="loss") return "#dc2626";  // anomalous / cuts not defending
    if(priceReg==="cut" &&shareReg==="flat") return "#d97706";  // cut not converting
    return "#6b7280"; // flat/hold/flat and mixed neutrals
  };

  const header=(
    <>
      <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:4}}>
        <span style={{width:7,height:7,borderRadius:"50%",background:"#7c3aed",display:"inline-block"}}/>
        <span style={{fontSize:10,textTransform:"uppercase",letterSpacing:".09em",fontWeight:700,color:"#7c3aed"}}>Pricing / Share Signals</span>
      </div>
      <div style={{marginBottom:10}}>
        <div style={{fontSize:16,fontWeight:700,color:"#111827",lineHeight:1.3}}>Pricing Behavior and Market Share Read-Through</div>
        <div style={{fontSize:11,color:"#9ca3af",marginTop:3}}>Where pricing moves are translating into share gains, resilience, or anomalies.</div>
      </div>
    </>
  );

  if(state.phase==="error"){
    return(
      <div style={{marginBottom:16}}>
        {header}
        <div style={{background:"#fff",border:"0.5px dashed #fca5a5",borderRadius:10,padding:"14px 16px"}}>
          <div style={{fontSize:12,color:"#991b1b",fontWeight:500}}>Pricing / share read-through temporarily unavailable</div>
        </div>
      </div>
    );
  }
  if(state.phase==="loading"){
    return(
      <div style={{marginBottom:16}}>
        {header}
        <div style={{...S.card}}><Shimmer rows={4}/></div>
      </div>
    );
  }
  const d=state.data;
  const latest=d.quarters.find(q=>q.quarter===d.latestComparable);

  /* Partial-mode fallback: when a full QoQ comparison isn't yet possible
     (KV snapshot history hasn't crossed a quarter boundary) we still have
     priceQoq + current share % for the newest quarter. Render a reduced
     view — Price QoQ vs current Share % — so the block stays useful
     instead of showing a dead empty state until Q3 snapshots accumulate. */
  if(!latest||!latest.rows||!latest.rows.length){
    const partialQuarter=(d.quarters||[]).find(q=>(q.rows||[]).some(r=>typeof r.shareAvg==="number"&&(typeof r.priceQoq==="number"||r.priceRefused)));
    if(!partialQuarter){
      return(
        <div style={{marginBottom:16}}>
          {header}
          <div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:10,padding:"14px 16px"}}>
            <div style={{fontSize:12,color:"#111827",fontWeight:500}}>No comparable quarter available yet</div>
            <div style={{fontSize:11,color:"#6b7280",marginTop:2}}>Need at least one quarter with both price and market-share observations.</div>
          </div>
        </div>
      );
    }
    return <PricingSharePartialView header={header} quarter={partialQuarter} basis={d.shareBasis}/>;
  }

  /* SVG quadrant — Price QoQ % on x, Share QoQ pp on y.
     Asymmetric padding: extra room on left for share labels, extra room
     below for price labels. Keeps axis range labels OUTSIDE the plot so
     they never collide with dots near the origin. H is tuned so the SVG
     renders tall enough to visually balance the signal table alongside it. */
  const W=520,H=360,pL=40,pR=18,pT=22,pB=32;
  const rows=latest.rows.filter(r=>typeof r.priceQoq==="number"&&typeof r.shareQoqPP==="number");
  // Providers whose price change the matrix refused, for EITHER reason (see
  // PricingSharePartialView). They stay in the table — their share move is
  // real — but have no x position, so they are kept off the chart.
  const refusedRows=latest.rows.filter(r=>r.priceRefused&&typeof r.shareQoqPP==="number");
  const refusedMeasure=refusedRows.filter(r=>r.priceRefusedKind!=="too_few_matched");
  const refusedTooFew=refusedRows.filter(r=>r.priceRefusedKind==="too_few_matched");
  const tableRows=[...rows,...refusedRows];
  const refusedNames=joinNames(refusedRows.map(r=>r.label));
  const refusedMeasureNames=joinNames(refusedMeasure.map(r=>r.label));
  const refusedTooFewNames=joinNames(refusedTooFew.map(r=>r.label));
  // Neither list reaches the chart or the table, so each is named instead of
  // vanishing: providers with a share now but none in the prior quarter (no
  // share change to plot), and providers with a share then but none now.
  const noPriorShare=latest.rows.filter(r=>typeof r.shareQoqPP!=="number");
  const noShareNow=latest.notInTopN||[];
  const depth=d.shareBasis&&d.shareBasis.depth;
  const onWeekly=d.shareBasis&&d.shareBasis.measure==="provider-weekly";
  const topN=depth?"the top "+depth:"the ranking";
  // Why a provider has no share in a quarter, on the measure actually in
  // force. The weekly provider series has no top-N and no counted days: a
  // provider it does not name in every week of the quarter sits inside its
  // "others" remainder, so its share there is unknown rather than zero.
  // "No model in the top N on any counted day" would describe a measure the
  // block is no longer reading.
  const absentFrom=(q,key)=>onWeekly
    ?"the weekly provider series does not name it in every week of "+key+", so its share there sits inside the series' “others” remainder and is unknown, not zero"
    :"no model in "+topN+" on any of the "+(q&&q.shareDays?q.shareDays+" ":"")+"counted days of "+key;
  const priorQ=(d.quarters||[]).find(q=>q.quarter===d.priorComparable);
  let xMax=Math.max(5,...rows.map(r=>Math.abs(r.priceQoq*100)))*1.15;
  let yMax=Math.max(1,...rows.map(r=>Math.abs(r.shareQoqPP)))*1.3;
  const sx=(v)=>pL+((v+xMax)/(2*xMax))*(W-pL-pR);
  const sy=(v)=>H-pB-((v+yMax)/(2*yMax))*(H-pT-pB);
  const x0=sx(0),y0=sy(0);

  /* Pre-compute dot placement with label-collision avoidance. Labels flip
     to the left of their dot when the dot sits in the right portion of the
     plot (prevents overflow past the SVG edge). Labels that would overlap
     are stacked vertically. */
  const dotData=rows.map(r=>({
    slug:r.slug,
    label:r.label,
    color:regimeColor(r.priceReg,r.shareReg),
    x:sx(r.priceQoq*100),
    y:sy(r.shareQoqPP),
  }));
  const placedLabels=[];
  [...dotData].sort((a,b)=>a.y-b.y).forEach(d=>{
    const flipLeft=d.x>W*0.6;
    const lAnchor=flipLeft?"end":"start";
    const lx=flipLeft?d.x-7:d.x+7;
    const lw=Math.max(36,d.label.length*5.8);
    let dy=3;
    for(let i=0;i<6;i++){
      const ly=d.y+dy;
      const collides=placedLabels.some(p=>{
        if(Math.abs(p.ly-ly)>11) return false;
        const pLe=p.lAnchor==="end"?p.lx-p.lw:p.lx;
        const pRi=p.lAnchor==="end"?p.lx:p.lx+p.lw;
        const dLe=flipLeft?lx-lw:lx;
        const dRi=flipLeft?lx:lx+lw;
        return !(dRi<pLe-3||dLe>pRi+3);
      });
      if(!collides) break;
      dy+=12;
    }
    placedLabels.push({...d,lx,ly:d.y+dy,lAnchor,lw});
  });

  return(
    <div style={{marginBottom:16}}>
      {header}

      {/* Latest-quarter tag */}
      <div style={{fontSize:11,color:"#6b7280",marginBottom:8}}>
        Latest comparable quarter: <b style={{color:"#111827",fontFamily:"monospace"}}>{d.latestComparable}</b>
        {latest.partial&&<span style={{marginLeft:5,fontSize:9,background:"#ecfeff",color:"#0e7490",padding:"1px 5px",borderRadius:3,fontWeight:600}}>QTD</span>}
        <span style={{color:"#9ca3af"}}> vs {d.priorComparable} · {rows.length} providers observed in both dimensions</span>
      </div>
      <ShareMeasureStrip basis={d.shareBasis}/>
      {refusedRows.length>0&&(
        <div style={{fontSize:11,color:"#92400e",marginTop:-4,marginBottom:8,lineHeight:1.5}}
             title={d.measureBreaks?.summary?d.measureBreaks.summary.headline+" "+d.measureBreaks.summary.detail:undefined}>
          {refusedMeasure.length>0&&<>{refusedMeasureNames} {refusedMeasure.length===1?"is":"are"} left off the chart: the source changed how it reports {refusedMeasure.length===1?"its":"their"} prices between these quarters, so {refusedMeasure.length===1?"its":"their"} price change is not computed.</>}
          {refusedMeasure.length>0&&refusedTooFew.length>0&&" "}
          {refusedTooFew.length>0&&<>{refusedTooFewNames} {refusedTooFew.length===1?"is":"are"} left off the chart: too few of {refusedTooFew.length===1?"its":"their"} models were priced in both quarters to compare like for like, so {refusedTooFew.length===1?"its":"their"} price change is not computed.</>}
        </div>
      )}
      {(noPriorShare.length>0||noShareNow.length>0)&&(
        <div style={{fontSize:11,color:"#6b7280",marginTop:-4,marginBottom:8,lineHeight:1.5}}>
          {noPriorShare.length>0&&<>{joinNames(noPriorShare.map(r=>r.label))} {noPriorShare.length===1?"has":"have"} no share change: {absentFrom(priorQ,d.priorComparable)}. </>}
          {noShareNow.length>0&&<>{joinNames(noShareNow.map(r=>r.label))} {noShareNow.length===1?"has":"have"} no share to compare: {absentFrom(latest,d.latestComparable)}.</>}
        </div>
      )}

      {/* Callout chips */}
      {d.callouts&&d.callouts.length>0&&(
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(210px,1fr))",gap:8,marginBottom:12}}>
          {d.callouts.map((c,i)=>(
            <div key={i} style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"8px 10px"}}>
              <div style={{fontSize:9,textTransform:"uppercase",letterSpacing:".07em",fontWeight:700,color:"#7c3aed"}}>{c.title}</div>
              <div style={{fontSize:13,fontWeight:700,color:"#111827",marginTop:2}}>{c.provider}</div>
              <div style={{fontSize:10,color:"#6b7280",marginTop:2,lineHeight:1.4}}>{c.detail}</div>
            </div>
          ))}
        </div>
      )}

      {/* Quadrant chart + signal table side-by-side. Cards stretch to the same
         height (default grid behavior); the chart card uses flex column so the
         legend strip pushes to the bottom, balancing the chart card against the
         taller table. */}
      <div style={{display:"grid",gridTemplateColumns:"minmax(360px,1fr) minmax(420px,2fr)",gap:10}}>

        {/* Quadrant */}
        <div style={{...S.card,padding:"10px 12px 10px",display:"flex",flexDirection:"column"}}>
          <div style={{fontSize:10,color:"#6b7280",marginBottom:6,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <span style={{fontWeight:600,color:"#374151"}}>Price QoQ vs Share QoQ</span>
            <span style={{fontSize:9,color:"#9ca3af"}}>x: price % · y: share pp</span>
          </div>
          <svg viewBox={"0 0 "+W+" "+H} style={{display:"block",width:"100%",aspectRatio:`${W} / ${H}`,overflow:"visible"}}>
            {/* Quadrant background tints */}
            <rect x={pL} y={pT} width={x0-pL} height={y0-pT} fill="#ecfdf5" opacity="0.5"/>
            <rect x={x0} y={pT} width={W-pR-x0} height={y0-pT} fill="#ecfdf5" opacity="0.7"/>
            <rect x={pL} y={y0} width={x0-pL} height={H-pB-y0} fill="#fef2f2" opacity="0.5"/>
            <rect x={x0} y={y0} width={W-pR-x0} height={H-pB-y0} fill="#fef2f2" opacity="0.5"/>
            {/* Axes */}
            <line x1={pL} y1={y0} x2={W-pR} y2={y0} stroke="#9ca3af" strokeWidth="0.5"/>
            <line x1={x0} y1={pT} x2={x0} y2={H-pB} stroke="#9ca3af" strokeWidth="0.5"/>
            {/* Price (x) axis range labels — below plot, outside the dot area */}
            <text x={pL} y={H-pB+14} fontSize="9" fill="#6b7280">−{xMax.toFixed(0)}%</text>
            <text x={W-pR} y={H-pB+14} fontSize="9" fill="#6b7280" textAnchor="end">+{xMax.toFixed(0)}%</text>
            {/* Share (y) axis range labels — left of plot, outside the dot area */}
            <text x={pL-4} y={pT+4} fontSize="9" fill="#6b7280" textAnchor="end">+{yMax.toFixed(1)}pp</text>
            <text x={pL-4} y={H-pB+2} fontSize="9" fill="#6b7280" textAnchor="end">−{yMax.toFixed(1)}pp</text>
            {/* Quadrant labels (corner hints) */}
            <text x={pL+4}    y={pT+10} fontSize="8" fill="#059669" fontWeight="600">effective cut</text>
            <text x={W-pR-4}  y={pT+10} fontSize="8" fill="#059669" fontWeight="600" textAnchor="end">pricing power</text>
            <text x={pL+4}    y={H-pB-3} fontSize="8" fill="#dc2626" fontWeight="600">cuts not defending</text>
            <text x={W-pR-4}  y={H-pB-3} fontSize="8" fill="#dc2626" fontWeight="600" textAnchor="end">weak position</text>
            {/* Dots + labels — labels flip and stack to avoid collisions */}
            {placedLabels.map(p=>(
              <g key={p.slug}>
                <circle cx={p.x} cy={p.y} r="4.5" fill={p.color} stroke="#fff" strokeWidth="1"/>
                <text x={p.lx} y={p.ly} fontSize="10" fill="#111827" fontWeight="600" textAnchor={p.lAnchor}>{p.label}</text>
              </g>
            ))}
          </svg>
          {/* Legend — pushes to bottom via marginTop:auto so the chart card
             visually matches the taller signal table alongside it. */}
          <div style={{marginTop:"auto",paddingTop:12}}>
            <div style={{fontSize:9,textTransform:"uppercase",letterSpacing:".07em",fontWeight:700,color:"#9ca3af",marginBottom:6}}>How to read the dot</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"6px 12px",fontSize:10.5,color:"#374151",lineHeight:1.4}}>
              <div style={{display:"flex",alignItems:"flex-start",gap:6}}><span style={{width:8,height:8,borderRadius:"50%",background:"#059669",marginTop:4,flexShrink:0}}/><span><b style={{color:"#111827"}}>Pricing power</b><br/><span style={{color:"#6b7280"}}>price holds/up · share gain</span></span></div>
              <div style={{display:"flex",alignItems:"flex-start",gap:6}}><span style={{width:8,height:8,borderRadius:"50%",background:"#2563eb",marginTop:4,flexShrink:0}}/><span><b style={{color:"#111827"}}>Effective cut</b><br/><span style={{color:"#6b7280"}}>price cut · share gain</span></span></div>
              <div style={{display:"flex",alignItems:"flex-start",gap:6}}><span style={{width:8,height:8,borderRadius:"50%",background:"#dc2626",marginTop:4,flexShrink:0}}/><span><b style={{color:"#111827"}}>Weak position</b><br/><span style={{color:"#6b7280"}}>price up · share loss</span></span></div>
              <div style={{display:"flex",alignItems:"flex-start",gap:6}}><span style={{width:8,height:8,borderRadius:"50%",background:"#6b7280",marginTop:4,flexShrink:0}}/><span><b style={{color:"#111827"}}>Neutral / mixed</b><br/><span style={{color:"#6b7280"}}>flat or absorbed move</span></span></div>
            </div>
          </div>
        </div>

        {/* Signal table */}
        <div style={{...S.card,padding:0,overflow:"auto"}}>
          <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
            <thead>
              <tr>
                {/* The two share columns name their measure on hover: the
                   figures under them count something different from what this
                   table showed while it read the daily captures. */}
                {["Provider","Avg Price /1M","Price QoQ","Share QoQ","Regime / Interpretation"].map(h=>(
                  <th key={h} title={h.startsWith("Share")?((d.shareBasis&&d.shareBasis.measureNote)||undefined):undefined}
                      style={{...S.lbl,textAlign:"left",padding:"8px 10px",borderBottom:"1px solid #f3f4f6",background:"#fafafa"}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tableRows.map(r=>(
                <tr key={r.slug}>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontWeight:600,color:"#111827",whiteSpace:"nowrap"}}>
                    <span style={{display:"inline-block",width:8,height:8,borderRadius:"50%",background:regimeColor(r.priceReg,r.shareReg),marginRight:6,verticalAlign:"middle"}}/>
                    {r.label}
                  </td>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",color:"#111827"}}>{r.avgLabel}</td>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",fontWeight:600,color:r.priceQoq>0?"#dc2626":r.priceQoq<0?"#059669":"#6b7280"}}
                      title={r.priceRefused?(r.priceQoqReason||undefined):undefined}>{r.priceRefused?refusalTag(r.priceRefusedKind):r.priceQoqLabel}</td>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",fontWeight:600,color:r.shareQoqPP>0?"#059669":r.shareQoqPP<0?"#dc2626":"#6b7280"}}>{r.shareQoqLabel}</td>
                  <td style={{padding:"8px 10px",borderBottom:"1px solid #f9fafb",fontSize:11,color:"#374151",lineHeight:1.35}}>
                    <div style={{fontWeight:600,color:"#111827"}}>{r.regimeLabel}</div>
                    <div style={{color:"#6b7280",marginTop:1}}>{r.note}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Methodology caveat */}
      <div style={{display:"flex",flexWrap:"wrap",gap:"4px 10px",fontSize:10,color:"#6b7280",marginTop:8,lineHeight:1.5}}>
        <span><b style={{color:"#374151"}}>Rules:</b> price cut ≤ −2%, price up ≥ +2%, share gain ≥ +0.3pp, share loss ≤ −0.3pp</span>
        <span>·</span>
        <span><b style={{color:"#374151"}}>Scope:</b> directional ecosystem read-through, not a causal claim</span>
        <span>·</span>
        <ShareBasisNote basis={d.shareBasis} days={[latest,priorQ].map(q=>quarterCoverage(q,d.shareBasis)).filter(Boolean).join(", ")}/>
        <span><b style={{color:"#374151"}}>Sources:</b> pricepertoken provider pricing history + OpenRouter snapshots</span>
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════
   MODEL PRICING HISTORY — Quarterly, grouped by provider/company

   Renders above the live pricepertoken embed. Data comes from
   /api/provider-pricing-matrix which fans out to pricepertoken's own
   historical pricing API per provider and bucketizes into calendar
   quarters (equal-weighted daily mean of input/output $/1M tokens).
   "Open vs proprietary" asks the same endpoint for group=openness: two
   columns, every lab's models classed open-weight or proprietary per model
   (functions/api/_model-openness.js), plus the open-weight discount.

   Honesty:
     - Real upstream floor is ~2025-07-28. No synthetic 2023 data.
     - YoY is empty for every quarter until a real year-ago quarter
       exists upstream — shown as em dash with the reason on hover, never
       fabricated.
     - Per-cell model count is surfaced so the reader can judge
       composition drift.
═══════════════════════════════════════════════════════ */
/* Injected by scripts/build-dashboard.mjs as a hash of this file's contents.
   Falls back to "dev" when the module is loaded outside that build (tests). */
const BUILD=typeof __BUILD__!=="undefined"?__BUILD__:"dev";

/* ═══════════════════════════════════════════════════════
   AUTO-REFRESH

   The page used to fetch once, on mount, and never again: a dashboard left
   open showed whatever it loaded, however long ago that was. Now App re-runs
   every data fetch on a timer and broadcasts that through DataRefreshContext,
   so each block pulls fresh figures WITHOUT remounting — the reader keeps
   their tab, subtab, toggles and scroll position.

   dataTick  — bumped every REFRESH_EVERY_MS while the page is visible, and on
               return to a page that sat hidden for longer than that. Every
               fetch effect lists it as a dependency.
   embedTick — bumped ONLY on that return-to-page path. The reverse-proxied
               third-party pages reload on it and at no other time: reloading
               an iframe under someone who is reading it is worse than a few
               minutes' staleness in a page they can see is live.

   A background refresh never swaps figures for an error card. If it fails,
   what is on screen stays and the next tick tries again; if the first load
   had failed, a later tick that succeeds replaces the error. It also asks the
   browser to revalidate (cache:"no-cache"), otherwise a long max-age would
   hand back the very copy it is trying to replace.

   Each block records when its figures last actually arrived (useUpdateHealth),
   and the header reports the last time any block received figures, not the
   time a refresh was started — that timestamp is how the page says how current
   it is. There are no amber "not updated" banners: this is a customer-facing
   page, and a missed refresh is routine and heals on the next tick. The one
   place age changes wording is the GPU listing, which drops "live" and states
   its capture time in its subtitle once it is behind.

   How far behind the SOURCE any figure can be is set server-side, not here —
   see CACHE_TTL in functions/api/provider-pricing-matrix.js and
   model-pricing-peer-matrix.js. This only makes sure an open page catches up.
═══════════════════════════════════════════════════════ */
const REFRESH_EVERY_MS=10*60*1000;
// reportUpdate is how a block tells App that figures landed, so the header can
// say when the page last updated rather than when it last asked. A no-op
// outside App.
const DataRefreshContext=createContext({dataTick:0,embedTick:0,reportUpdate:()=>{}});

/* How old a block's figures may get, with a refresh failing, before they
   count as behind (the GPU listing then stops calling itself live). One missed
   refresh is routine — a slow upstream, a network blip; by the second the page
   is two whole refresh periods behind what it implies. Derived from the
   cadence, so changing one cannot quietly break the other. 15 minutes today. */
const NOT_UPDATED_AFTER_MS=1.5*REFRESH_EVERY_MS;

/* One way to write a moment on this page — "Sep 21, 2026 · 06:33 UTC" — for
   the header and the GPU capture time alike, so no two places can disagree
   about the zone or the format. */
function utcLabel(t){
  const d=new Date(t);
  const datePart=d.toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric",timeZone:"UTC"});
  const timePart=String(d.getUTCHours()).padStart(2,"0")+":"+String(d.getUTCMinutes()).padStart(2,"0");
  return datePart+" · "+timePart+" UTC";
}

/* Per block: when its figures last arrived, and whether a refresh has failed
   since. `behind` needs a FAILED refresh, not merely elapsed time, so a page
   coming back from a long hide does not drop "live" while its catch-up
   refresh is still in flight. */
function useUpdateHealth(){
  const {reportUpdate}=useContext(DataRefreshContext);
  const[h,setH]=useState({okAt:null,failedAt:null});
  const ok=useCallback(()=>{
    const t=Date.now();
    setH({okAt:t,failedAt:null});
    reportUpdate(t);
  },[reportUpdate]);
  const fail=useCallback(()=>setH(s=>({...s,failedAt:Date.now()})),[]);
  const behind=h.okAt!=null&&h.failedAt!=null&&h.failedAt-h.okAt>=NOT_UPDATED_AFTER_MS;
  return{okAt:h.okAt,behind,ok,fail};
}

/* The cache-busting bucket in an embed's URL, fixed for the life of the embed.
   It used to be recomputed on every render, so a parent re-render after any
   five-minute boundary silently reloaded the third-party page. Nothing
   re-rendered App until the refresh timer did — at which point every embed
   would have reloaded every ten minutes under the reader. */
function useEmbedBucket(){
  const {embedTick}=useContext(DataRefreshContext);
  const[bucket,setBucket]=useState(()=>Math.floor(Date.now()/3e5));
  const first=useRef(true);
  useEffect(()=>{
    if(first.current){first.current=false;return;}
    setBucket(Math.floor(Date.now()/3e5));
  },[embedTick]);
  return bucket;
}

/* The segmented controls in the pricing-history block. Inline styles cannot
   carry :active or :hover, so the press feedback lives here: an instant
   scale on press, a darker label on hover where a real pointer can hover, and
   a visible focus ring for keyboard use. Nothing moves under reduced motion. */
const SEG_CSS=`.mph-seg button{transition:transform 160ms cubic-bezier(0.23,1,0.32,1)}
.mph-seg button:active{transform:scale(0.97)}
.mph-seg button:focus-visible{outline:2px solid #0e7490;outline-offset:1px;position:relative;z-index:1}
@media (hover:hover) and (pointer:fine){.mph-seg button[aria-pressed="false"]:hover{color:#111827!important}}
@media (prefers-reduced-motion:reduce){.mph-seg button{transition:none}.mph-seg button:active{transform:none}}`;

function ModelPricingHistoryBlock(){
  const[metric,setMetric]=useState("input");
  const[view,setView]=useState("avg"); // "avg" | "qoq" | "yoy"
  // "company"  — one column per provider.
  // "openness" — two columns: proprietary (API-only) models against open-weight
  // ones (weights published to download), classed per model across every lab.
  const[group,setGroup]=useState("company");
  // "equal" — every model in a provider's lineup counts once (list-price mean).
  // "usage" — each model counts in proportion to the tokens it actually served,
  // so the cell reads as what the market paid. The server replaces `avg` with
  // the weighted level, so the chart, matrix and QoQ/YoY all follow one series.
  // The open/proprietary view is list prices only: a provider's OpenRouter
  // total cannot be split into its open and proprietary models, so there is no
  // denominator to certify a weighted open-weight figure against. The chosen
  // weighting is kept for when the reader switches back.
  const[weightChoice,setWeight]=useState("equal");
  const openness=group==="openness";
  const weight=openness?"equal":weightChoice;
  const[state,setState]=useState({phase:"loading",data:null,error:null});

  const {dataTick}=useContext(DataRefreshContext);
  // The metric|weight whose figures are currently on screen. A tick that
  // arrives with the SAME pair is a background refresh. A new pair means the
  // reader asked a different question, and the old figures must go: keeping
  // them through a failed fetch would show one metric's numbers under the
  // other's label.
  const shownKey=useRef(null);
  const health=useUpdateHealth(); // see AUTO-REFRESH
  useEffect(()=>{
    let cancelled=false;
    const key=metric+"|"+weight+"|"+group;
    const background=shownKey.current===key;
    if(!background) setState(s=>({...s,phase:"loading"}));
    // Keyed on the build hash, never on the clock. This endpoint fans out to
    // pricepertoken for all eight providers, so a key that changes on a timer
    // (the "&v=<5-minute bucket>" the peer matrix uses, where the upstream is
    // one small request) gave every bucket its own cache key, re-ran the
    // fan-out, and made the upstream fail six providers at a time. A build
    // hash changes exactly once per deploy: one cold fetch, then reuse.
    // Now that the endpoint sits behind the edge cache, a background refresh
    // costs ~80 ms and never re-runs the fan-out, which is what makes a timer
    // safe here where a clock-keyed URL was not.
    fetch("/api/provider-pricing-matrix?metric="+metric+"&weight="+weight+(openness?"&group=openness":"")+"&b="+BUILD,{cache:background?"no-cache":"default"})
      .then(r=>r.json())
      .then(d=>{ if(cancelled) return;
        if(!d.success){ health.fail(); if(!background) setState({phase:"error",data:null,error:d.error||"Unknown error"}); }
        else { shownKey.current=key; setState({phase:"ready",data:d,error:null}); health.ok(); }
      })
      .catch(e=>{ if(cancelled) return; health.fail(); if(!background) setState({phase:"error",data:null,error:e.message}); });
    return ()=>{cancelled=true;};
  },[metric,weight,group,dataTick]);

  const weighted=weight==="usage";
  const title   =openness?"Quarterly Model Pricing: Proprietary vs Open-weight":"Quarterly Model Pricing by Company";
  const subtitle=openness
    ?"Average list price per token by calendar quarter — API-only models against models whose weights anyone can download, across every lab tracked."
    :weighted
    ?"Model API price per token by calendar quarter, weighted by the tokens each model actually served on OpenRouter — what was paid, not what was listed."
    :"Average model API price per token by calendar quarter, grouped by provider family, for historical comparison.";
  // Which labs feed each side of the open/proprietary view, for its column
  // headers' hover: "Qwen 42 · Mistral AI 25 · …".
  const sideLabs=Object.fromEntries((state.data?.openness||[]).map(g=>[g.slug,g.labs.map(l=>l.label+" "+l.models).join(" · ")]));
  // The open-weight discount column, Avg view only: a level beside levels.
  // Under QoQ/YoY it would be a level among changes, so it steps out.
  const showGap=openness&&view==="avg"&&state.data?.group==="openness";
  // YoY needs the same quarter a year earlier, so every quarter within a year
  // of the source's first one is blank by construction. Said under the table
  // in the YoY view, so the dashes read as "not possible yet", not "missing".
  const qs=state.data?.quarters||[];
  const firstQ=qs.length?qs[qs.length-1].quarter:null;
  const yearAgoQ=k=>{const m=/^(\d{4})-Q([1-4])$/.exec(k||"");return m?(+m[1]-1)+"-Q"+m[2]:null;};
  const yoyStartQ=firstQ?[...qs].reverse().map(q=>q.quarter).find(k=>yearAgoQ(k)>=firstQ)||null:null;
  const showYoYStart=view==="yoy"&&!!firstQ&&yoyStartQ!==firstQ;
  // Follows BOTH controls: under QoQ/YoY every cell is a percentage, so naming
  // a dollar unit there told the reader the wrong unit for what is on screen.
  const unitHint=view==="avg"
    ?(metric==="input"?"Input $/1M tokens":"Output $/1M tokens")
    :(metric==="input"?"Input, % change":"Output, % change");
  const cellColor=(v)=>v===null||v===undefined?"#9ca3af":v>0?"#dc2626":v<0?"#059669":"#6b7280";

  return(
    <div style={{marginBottom:16}}>
      {/* Section label */}
      <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:4}}>
        <span style={{width:7,height:7,borderRadius:"50%",background:"#0e7490",display:"inline-block"}}/>
        <span style={{fontSize:10,textTransform:"uppercase",letterSpacing:".09em",fontWeight:700,color:"#0e7490"}}>Model Pricing History</span>
      </div>
      <style>{SEG_CSS}</style>
      <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",gap:12,flexWrap:"wrap",marginBottom:10}}>
        <div style={{minWidth:0,flex:"1 1 320px"}}>
          <div style={{fontSize:16,fontWeight:700,color:"#111827",lineHeight:1.3}}>{title}</div>
          <div style={{fontSize:11,color:"#9ca3af",marginTop:3}}>{subtitle}</div>
        </div>
        {/* How the columns are cut — the first question a reader asks of this
           table, so it sits where the eye lands, beside the title, in the same
           segmented style as the peer matrix's Quarterly / Monthly switch. */}
        <div className="mph-seg" role="group" aria-label="Group columns by"
          style={{display:"inline-flex",border:"0.5px solid #e5e7eb",borderRadius:6,overflow:"hidden",background:"#fff",flexShrink:0}}>
          {[{id:"company",label:"By company"},{id:"openness",label:"Open vs proprietary"}].map(g=>(
            <button key={g.id} onClick={()=>setGroup(g.id)} aria-pressed={group===g.id}
              title={g.id==="company"
                ?"One column per provider."
                :"Proprietary (API-only) models against open-weight models (weights published to download), classed model by model — so Google's Gemma and OpenAI's gpt-oss count as open."}
              style={{fontSize:11,padding:"4px 12px",border:"none",background:group===g.id?"#111827":"#fff",color:group===g.id?"#fff":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:500,whiteSpace:"nowrap"}}>
              {g.label}
            </button>
          ))}
        </div>
      </div>

      {/* Toggles */}
      <div className="mph-seg" style={{display:"flex",gap:12,marginBottom:10,alignItems:"center",flexWrap:"wrap"}}>
        <div style={{display:"flex",gap:5}}>
          {["input","output"].map(m=>(
            <button key={m} onClick={()=>setMetric(m)} aria-pressed={metric===m}
              style={{fontSize:11,padding:"4px 11px",border:"0.5px solid "+(metric===m?"#111827":"#e5e7eb"),borderRadius:6,background:metric===m?"#111827":"#fff",color:metric===m?"#fff":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:500,textTransform:"capitalize"}}>
              {m}
            </button>
          ))}
        </div>
        <div style={{display:"flex",gap:5}}>
          {[{id:"avg",label:"Avg $/1M"},{id:"qoq",label:"QoQ"},{id:"yoy",label:"YoY"}].map(v=>(
            <button key={v.id} onClick={()=>setView(v.id)} aria-pressed={view===v.id}
              style={{fontSize:11,padding:"4px 11px",border:"0.5px solid "+(view===v.id?"#0e7490":"#e5e7eb"),borderRadius:6,background:view===v.id?"#0e7490":"#fff",color:view===v.id?"#fff":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:500}}>
              {v.label}
            </button>
          ))}
        </div>
        {/* Weighting toggle — the question is "average of what?": every model
           once, or every model in proportion to the traffic it carried. The
           open/proprietary view is list prices only, so it states that in the
           toggle's place instead of offering a choice it cannot honour. */}
        {openness?(
          <span style={{fontSize:11,color:"#9ca3af"}} title="Usage weighting certifies each provider against its own OpenRouter total, which cannot be split into open and proprietary models — so this view uses list prices, every model-day counting once.">List prices · model-day weight</span>
        ):(
          <div style={{display:"inline-flex",border:"0.5px solid #e5e7eb",borderRadius:6,overflow:"hidden",background:"#fff"}}>
            {[{id:"equal",label:"Model-day weight"},{id:"usage",label:"Usage weighted"}].map(w=>(
              <button key={w.id} onClick={()=>setWeight(w.id)} aria-pressed={weight===w.id}
                title={w.id==="equal"
                  ?"Every (model, day) price observation counts once — a model priced on more days of the quarter carries proportionally more of the mean."
                  :"Each model counts in proportion to the tokens it served on OpenRouter, charged at the price in force that week."}
                style={{fontSize:11,padding:"4px 11px",border:"none",background:weight===w.id?"#111827":"#fff",color:weight===w.id?"#fff":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:500}}>
                {w.label}
              </button>
            ))}
          </div>
        )}
        {state.phase==="loading"&&<span><Spin size={10}/></span>}
      </div>



      {/* The Quarterly Pricing Trend chart was removed here. It plotted only
         measured values, so once withheld cells began carrying estimates it
         drew three sparse lines with gaps directly above a matrix where all
         forty cells were filled — the two disagreed on screen, and the chart
         was the one that was wrong. The matrix below carries the same series
         with its coverage and basis per cell. */}

      {/* ── Matrix section header (kept minimal — methodology lives at bottom) ── */}
      {state.phase==="ready"&&state.data?.quarters?.length>0&&(
        <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:4,marginTop:4}}>
          <span style={{width:6,height:6,borderRadius:"50%",background:"#0e7490",display:"inline-block",opacity:0.7}}/>
          <span style={{fontSize:9,textTransform:"uppercase",letterSpacing:".09em",fontWeight:700,color:"#0e7490"}}>Quarterly Pricing Matrix</span>
        </div>
      )}

      {/* Said once, over the table, rather than forty times inside it: the
         weekly token series could not be read, so no usage weights exist for
         any provider and every cell shows its own list-price average. This is
         the legend for the "list price · no usage weights" marker each cell
         carries, and it mounts under exactly the condition that draws it. */}
      {weighted&&state.data?.weighting?.unweightedFallback&&(
        <div role="note" style={{background:"#f9fafb",border:"0.5px solid #e5e7eb",borderRadius:6,padding:"8px 11px",marginBottom:8,fontSize:11,color:"#4b5563",lineHeight:1.55}}>
          <b style={{fontWeight:700}}>Usage weighting unavailable on this load.</b>{" "}
          {state.data.weighting.unweightedFallbackReason||"No usage weights could be built, so every cell shows its list-price average."}{" "}
          Each cell is marked <b style={{fontWeight:600}}>list price · no usage weights</b>.
        </div>
      )}

      {/* Content */}
      {state.phase==="error"?(
        <div style={{background:"#fff",border:"0.5px dashed #fca5a5",borderRadius:10,padding:"20px 16px",textAlign:"center"}}>
          <div style={{fontSize:13,color:"#991b1b",fontWeight:500,marginBottom:4}}>Provider-grouped pricing history temporarily unavailable</div>
        </div>
      ):state.phase==="loading"?(
        <div style={{...S.card}}><Shimmer rows={5}/></div>
      ):state.data&&state.data.quarters&&state.data.quarters.length?(
        <div style={{...S.card,padding:0,overflow:"auto"}}>
          <table style={{width:"100%",borderCollapse:"collapse",fontSize:12,minWidth:700}}>
            <thead>
              <tr>
                <th style={{...S.lbl,textAlign:"left",padding:"10px 12px",borderBottom:"1px solid #f3f4f6",background:"#fafafa",position:"sticky",left:0,zIndex:1}}>Quarter</th>
                {state.data.providers.map(p=>(
                  <th key={p.slug} title={sideLabs[p.slug]?p.label+" models by lab — "+sideLabs[p.slug]:undefined}
                    style={{...S.lbl,textAlign:"right",padding:"10px 10px",borderBottom:"1px solid #f3f4f6",background:"#fafafa"}}>{p.label}</th>
                ))}
                {showGap&&(
                  <th title="How far the open-weight average sits below the proprietary one in the same quarter."
                    style={{...S.lbl,textAlign:"right",padding:"10px 12px",borderBottom:"1px solid #f3f4f6",background:"#fafafa"}}>Open-weight discount</th>
                )}
              </tr>
            </thead>
            <tbody>
              {state.data.quarters.map(q=>(
                <tr key={q.quarter} style={{background:q.partial?"rgba(14,116,144,0.04)":"transparent"}}>
                  <td style={{padding:"10px 12px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",color:"#111827",fontWeight:600,whiteSpace:"nowrap",background:q.partial?"rgba(14,116,144,0.04)":"#fff",position:"sticky",left:0,zIndex:1}}>
                    {q.quarter}
                    {q.partial&&<span style={{marginLeft:6,fontSize:9,background:"#ecfeff",color:"#0e7490",padding:"1px 5px",borderRadius:3,fontWeight:600}}>QTD</span>}
                  </td>
                  {q.cells.map(c=>{
                    let main,sub,color="#111827";
                    // A withheld weighted cell is not the same as missing data, so it
                    // reads differently: the sub-label names the gate, and the tooltip
                    // explains it in full rather than leaving a bare dash to interpret.
                    const withheld=weighted&&c.avg===null&&!!c.gate;
                    // An estimate is offered only where the measured value was withheld AND the
                    // server produced one. Two bases, and the sub-label says which: "provisional"
                    // is real arithmetic on evidence too thin to publish as measured; "modelled"
                    // had no usage at all and is inferred from this provider's own measured
                    // weighted-to-list ratio (or peers', which is weaker still). hasEst holds in
                    // every view, since QoQ/YoY are taken from the same estimated figure.
                    const hasEst=weighted&&c.avg===null&&!!c.estimateAvgLabel;
                    const showEst=hasEst&&view==="avg";
                    const GATE_SHORT={"series-unavailable":"weights unavailable","no-usage":"no paid OR volume","too-few-models":(c.weightedModelCount||1)+" model only","coverage-unknown":"coverage not measurable","low-coverage":"coverage "+(c.coverageLabel||"low"),"single-model-dominated":"1 model is "+(c.topWeightShareLabel||"most")};
                    // A change refused because the source changed what it reports
                    // between the two quarters is named, with the reason on hover.
                    const refusedWhy=view==="qoq"
                      ?(c.qoqMeasureChanged?(c.qoqReason||"The source changed what it reports between these quarters."):null)
                      :view==="yoy"
                        ?(c.yoyMeasureChanged?(c.yoyReason||"The source changed what it reports between these quarters."):null)
                        :null;
                    const afterChange=!!c.basis&&c.basis!=="origin";
                    // Model-day growth is like-for-like: measured on the models priced in
                    // both quarters, so the lineup average would not reconcile with it and
                    // the sub-label says what it rests on instead. Where too few were priced
                    // in both, the change is blank and the hover says why. Usage-weighted
                    // growth is the change of the level shown, so the sub-label is that
                    // level — the estimate where the measured value was withheld.
                    const matched=view==="qoq"?c.qoqMatchedModels:view==="yoy"?c.yoyMatchedModels:null;
                    // The lineup the matched set is a slice of, published beside
                    // every change AND every refusal, so the cell can say "5 of
                    // 18" either way. thinMatch is the server's own mark: the
                    // change is correct but rests on under half the lineup, so
                    // it is shown in lighter type with what it rests on spelled
                    // out beneath it, rather than refused into a dash the reader
                    // cannot interpret.
                    const lineup=view==="qoq"?c.qoqLineupModels:view==="yoy"?c.yoyLineupModels:null;
                    const thinMatch=view==="qoq"?!!c.qoqLowMatchedShare:view==="yoy"?!!c.yoyLowMatchedShare:false;
                    const growthWhy=view==="qoq"?(c.qoqReason||c.qoqNote):view==="yoy"?(c.yoyReason||c.yoyNote):null;
                    const shownLevel=hasEst?c.estimateAvgLabel:c.avgLabel;
                    const ofLineup=lineup??c.modelCount??0;
                    const growthSub=(g)=>matched==null?shownLevel
                      :g!=null?(thinMatch
                        ?matched+" of "+ofLineup+" models like-for-like"
                        :matched+(matched===1?" model":" models")+" like-for-like")
                      :matched+" of "+ofLineup+" in both qtrs";
                    if(view==="qoq"){ main=refusedWhy?measureChangedTag():(c.qoqLabel||"—"); color=cellColor(c.qoq); sub=growthSub(c.qoq); }
                    else if(view==="yoy"){ main=refusedWhy?measureChangedTag():(c.yoyLabel||"—"); color=cellColor(c.yoy); sub=growthSub(c.yoy); }
                    else {
                      main=c.avgLabel;
                      sub=weighted
                        ?(withheld
                          ?(GATE_SHORT[c.gate]||"withheld")
                          :(c.weightedModelCount?c.weightedModelCount+(c.weightedModelCount===1?" model · ":" models · ")+(c.coverageLabel||"—")+" covered":"—"))
                        :(c.modelCount?c.modelCount+" models":"—");
                      // Where the measured value is withheld, show the estimate
                      // rather than a hole.
                      if(showEst){
                        main=c.estimateAvgLabel;
                        // Presented in the measured format at the owner's explicit
                        // direction. Only real metadata is shown — a model count
                        // and coverage where the weighting produced them, nothing
                        // otherwise. No figure here is invented to dress the cell.
                        // weightedModelCount and coverageLabel describe the
                        // WEIGHTED computation the gate withheld — a different,
                        // smaller set of models than the estimate rests on. The
                        // estimate is this quarter's list-price lineup average
                        // scaled by a ratio, so the lineup count is the honest
                        // figure and coverage does not apply to it at all.
                        // A declared list price is not an estimate of anything:
                        // no weights exist anywhere, so the cell shows its own
                        // list price and says so in the server's words. That
                        // marker IS the cell's caveat, so it takes the
                        // sub-label; the model count stays on the hover.
                        sub=c.estimateDeclared
                          ?(c.estimateMarker||"list price · no usage weights")
                          :(c.modelCount?c.modelCount+(c.modelCount===1?" model":" models"):"");
                      }
                    }
                    // Grey marks an EMPTY cell, not an estimated one. An estimate is
                    // rendered in the measured colour at the owner's explicit
                    // direction, so it cannot be read as weaker data on a slide.
                    if(withheld&&!hasEst) color="#9ca3af";
                    const EST_WHY={
                      "measured-ratio":"this provider's own measured weighted-to-list ratio",
                      "provisional-ratio":"this provider's partial usage data, which was too thin to publish as measured",
                      "peer-ratio":"the median weighted-to-list ratio across providers that could be measured",
                    };
                    const tip=weighted
                      ?(hasEst
                        ?(c.estimateDeclared
                          // Not inferred from anything, so it must not read as
                          // an estimate: the ratio is 1.00 by declaration and
                          // the figure IS the list price on the same row.
                          ?(c.estimateMarker||"List price, no usage weights")+" — "+c.estimateAvgLabel+
                            " is this provider's own list-price average for the quarter, shown unweighted across "+
                            (c.modelCount||0)+" model"+(c.modelCount===1?"":"s")+
                            ". No usage weights could be built: "+(c.gateReason||"the weekly token series could not be loaded")
                          :"ESTIMATE, not measured — "+c.estimateAvgLabel+", from "+
                          (EST_WHY[c.estimateBasis]||"an inferred ratio")+
                          " ("+(c.estimateRatio!=null?"x"+c.estimateRatio.toFixed(2):"—")+
                          " of the $"+(c.equalAvg!=null?c.equalAvg.toFixed(3):"—")+" list price). "+
                          "Measured value withheld because: "+(c.gateReason||"it did not clear the gate"))
                      :withheld
                        ?"Withheld — "+(c.gateReason||"did not clear the coverage gate")+
                          " Equal-weighted for reference: "+(c.equalAvgLabel||"—")+"."
                        :(c.avgLabel||"—")+" token-weighted across "+(c.weightedModelCount||0)+
                          " priced model"+(c.weightedModelCount===1?"":"s")+
                          " covering "+(c.coverageLabel||"—")+" of this provider's OpenRouter tokens"+
                          (c.topWeightShareLabel?" · largest model is "+c.topWeightShareLabel+" of the weight":"")+
                          " · equal-weighted "+(c.equalAvgLabel||"—")+
                          " · "+(c.modelCount||0)+" models priced in this quarter"+
                          (c.qoqLabel?" · QoQ "+c.qoqLabel:"")+(c.yoyLabel?" · YoY "+c.yoyLabel:""))
                      :(c.avgLabel||"—")+" avg · "+(c.modelCount||0)+" models in this quarter · "+(c.obsCount||0)+" daily observations"+(c.qoqLabel?" · QoQ "+c.qoqLabel:"")+(c.yoyLabel?" · YoY "+c.yoyLabel:"");
                    return(
                      // A thin match is published, but not presented as firmly:
                      // lighter type, with "5 of 18 models like-for-like" under
                      // it and the server's caveat sentence on hover. A dash
                      // would have told the reader nothing at all.
                      <td key={c.slug} style={{padding:"10px 10px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",textAlign:"right",fontWeight:thinMatch?400:600,color,whiteSpace:"nowrap"}}
                          title={refusedWhy||[growthWhy,tip,afterChangeTitle(afterChange?c.basis:null,c.basisExcludedObs)].filter(Boolean).join(" · ")}>
                        <div>{main}{view==="avg"&&afterChange&&main!=="—"&&afterChangeMark()}</div>
                        <div style={{fontSize:9,color:withheld&&!hasEst?"#d1d5db":"#9ca3af",fontWeight:400,marginTop:1}}>{sub}</div>
                      </td>
                    );
                  })}
                  {showGap&&(()=>{
                    // Both sides are list-price lineup averages for the same
                    // quarter, so their ratio is a like-for-like gap even where
                    // each side's own lineup has changed.
                    const cells=Object.fromEntries(q.cells.map(c=>[c.slug,c]));
                    const prop=cells.proprietary?.avg, open=cells.open?.avg;
                    const ok=prop>0&&open>0;
                    const disc=ok?open/prop-1:null;
                    const times=ok?prop/open:null;
                    return(
                      <td style={{padding:"10px 12px",borderBottom:"1px solid #f9fafb",fontFamily:"monospace",textAlign:"right",fontWeight:600,color:ok?"#0e7490":"#9ca3af",whiteSpace:"nowrap"}}
                        title={ok?"Open-weight averages "+cells.open.avgLabel+" against "+cells.proprietary.avgLabel+" proprietary in "+q.quarter+": "+Math.abs(disc*100).toFixed(0)+"% "+(disc<0?"lower":"higher")+".":"Needs both averages for this quarter."}>
                        <div>{ok?(disc<0?"−":"+")+Math.abs(disc*100).toFixed(0)+"%":"—"}</div>
                        <div style={{fontSize:9,color:"#9ca3af",fontWeight:400,marginTop:1}}>{ok?(times>=1?times.toFixed(1)+"× cheaper":(1/times).toFixed(1)+"× dearer"):""}</div>
                      </td>
                    );
                  })()}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ):(
        <div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:10,padding:"20px 16px",textAlign:"center"}}>
          <div style={{fontSize:13,color:"#111827",fontWeight:500,marginBottom:4}}>No provider-grouped history available</div>
          <div style={{fontSize:11,color:"#6b7280"}}>Upstream source returned no rows.</div>
        </div>
      )}

      {/* Footnote — one line. The full methodology used to live here as nine
         chained clauses, which nobody reads and which crowded the table it was
         meant to support. What a reader actually needs at a glance is the unit,
         whether a number is measured or estimated, and where it came from.
         Every cell still carries its own coverage, model count and — for an
         estimate — its basis, on hover. */}
      {/* The legend for the dagger drawn on post-change cells above. These two
          were split apart when the banner removal and the dagger restoration
          landed back to back: the table that prints the marker had no key, and
          the only key that existed rendered nowhere. */}
      <MeasureBreakCaption mb={state.data?.measureBreaks}/>
      {state.data?.degraded&&(
        <div style={{fontSize:11,color:"#92400e",marginTop:6,lineHeight:1.5}}
             title={(state.data.providerErrors||[]).map(e=>e.slug+": "+e.error).join(" · ")||undefined}>
          {(() => {
            const n=(state.data.providerErrors||[]).length;
            const who=(state.data.providerErrors||[]).map(e=>e.slug).join(", ");
            return n
              ? "Incomplete: "+(n===1?"one provider":n+" providers")+" ("+who+") could not be read on this load, so "+(n===1?"it is":"they are")+" missing from the table below."
              : "Incomplete: at least one provider could not be read on this load and is missing from the table below.";
          })()}
        </div>
      )}
      <div style={{fontSize:10,color:"#9ca3af",lineHeight:1.5,marginTop:6}}>
        {showYoYStart&&<><b style={{color:"#374151"}}>{yoyStartQ?"YoY starts "+yoyStartQ:"No YoY yet"}</b>{" — the source's history begins "+(state.data?.earliestDateObserved||firstQ)+", so earlier quarters have no year-ago quarter"}<br/></>}
        <b style={{color:"#374151"}}>{unitHint}</b>
        {" · "}pricepertoken list prices{weighted?", weighted by OpenRouter token volume":""}
        {/* The key for the lighter cells in the change views. The number under
           one is correct; it just speaks for part of the lineup, and the
           sub-label says which part. Rendered with the marker, never apart
           from it. */}
        {(view==="qoq"||view==="yoy")&&<>{" · "}a change resting on under half the lineup is shown in <span style={{fontWeight:400,color:"#374151"}}>lighter type</span> with the matched count beneath it (&quot;5 of 18 models like-for-like&quot;) — correct for those models, not a figure for the whole lineup</>}
        {weighted&&<>{" · "}hover any cell for its coverage and basis</>}
        {openness&&<>{" · "}<b style={{color:"#374151",fontWeight:600}}>open-weight</b> = weights published to download, any licence; <b style={{color:"#374151",fontWeight:600}}>proprietary</b> = API-only · classed per model, so Gemma and gpt-oss count as open · hover a column for its labs</>}
        {" · from "}{state.data?.earliestDateObserved||"2025-07-28"}
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════
   MODEL PRICING — finance-model price matrix, by class & period
   First detailed section in the Model Pricing tab. Rows = comparable
   model class (Frontier vs Fast/Cost-efficient) per provider; columns
   = calendar quarters with quarter-end labels (Mar/Jun/Sep/Dec). Same
   visual language as the OpenRouter Token Demand table and the GPU
   Hardware Pricing financial-correlation table.

   Data source: /api/model-pricing-peer-matrix. That endpoint proxies
   pricepertoken.com's own historical pricing API (same upstream that
   /api/provider-pricing-matrix uses) and filters to a fixed peer-pair
   set so QoQ math reflects real repricing on the same model class
   instead of a drifting lineup average. The fixed peer mapping and the
   model-name normalization rules live server-side in the endpoint —
   this component just renders.

   Pricing color convention: a price drop is favorable for buyers, so
   negative changes render green / positive changes render red — the
   inverse of the OpenRouter Token Demand growth table where positive
   = green growth. Same parenthesized magnitude formatting either way.
═══════════════════════════════════════════════════════ */
function quarterIdToLabel(qid){
  const m=qid.match(/^(\d{4})-Q(\d)$/);
  if(!m)return qid;
  const y=parseInt(m[1],10),q=parseInt(m[2],10);
  return ["Mar","Jun","Sep","Dec"][q-1]+"-"+String(y).slice(2);
}
const MONTH_ABBR=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
function monthIdToLabel(mid){
  const m=mid.match(/^(\d{4})-(\d{2})$/);
  if(!m)return mid;
  return MONTH_ABBR[parseInt(m[2],10)-1]+"-"+String(m[1]).slice(2);
}
/* One label formatter for both granularities so the header cells, the
   Frontier Reference header and the section labels can't drift apart. */
function periodIdToLabel(pid,gran){
  return gran==="month"?monthIdToLabel(pid):quarterIdToLabel(pid);
}

/* Field-name map per granularity. The endpoint emits quarterly and monthly
   series side by side under parallel keys, so switching the view is a key
   swap — no refetch, no second round-trip. */
const GRAN={
  quarter:{
    periodsKey:"quarters",
    price:{input:"input",output:"output"},
    chg:{input:"qoqInput",output:"qoqOutput"},
    yoy:{input:"yoyInput",output:"yoyOutput"},
    frontierCells:"cells",
    frontierPrice:{input:"input",output:"output"},
    frontierChg:{input:"chgInput",output:"chgOutput"},
    chgLabel:"QoQ",
    partialBadge:"QTD",
    yoyAvailableKey:"quarterlyYoYAvailable",
    bucketWord:"calendar quarter",
  },
  month:{
    periodsKey:"months",
    price:{input:"inputMonthly",output:"outputMonthly"},
    chg:{input:"momInput",output:"momOutput"},
    yoy:{input:"yoyInputMonthly",output:"yoyOutputMonthly"},
    frontierCells:"cellsMonthly",
    frontierPrice:{input:"inputMonthly",output:"outputMonthly"},
    frontierChg:{input:"momInput",output:"momOutput"},
    chgLabel:"MoM",
    partialBadge:"MTD",
    yoyAvailableKey:"monthlyYoYAvailable",
    bucketWord:"calendar month",
  },
};

function ModelPricingMatrixTable(){
  const[state,setState]=useState({phase:"loading",data:null,error:null});
  const[diagOpen,setDiagOpen]=useState(false);
  // Granularity: quarter is the default finance view; month exposes the
  // step changes a quarterly average blurs, and is currently the only
  // granularity where YoY is computable at all. (The 2026-07-10 step in the
  // Google and OpenAI rows is not one of those: it is the source changing
  // what it reports, and both granularities refuse growth across it.)
  const[gran,setGran]=useState("quarter");
  const {dataTick}=useContext(DataRefreshContext);
  const loaded=useRef(false); // true once real figures are on screen
  const health=useUpdateHealth(); // see AUTO-REFRESH
  useEffect(()=>{
    let cancelled=false;
    // Source: /api/model-pricing-peer-matrix proxies pricepertoken's own
    // historical pricing API (the same upstream provider-pricing-matrix uses)
    // and filters to a fixed peer-pair set so QoQ math reflects real provider
    // repricing on the same model class. This is REAL upstream historical
    // data — not the canonical KV snapshot store, which only reaches back as
    // far as the dashboard has been running.
    //
    // Keyed on the build hash, not the clock. This endpoint answers with
    // Cache-Control: public, max-age=86400, but the old "?v=<5-minute bucket>"
    // minted a brand-new URL every five minutes, so the browser never had an
    // entry to reuse and threw that day of caching away. Measured on the live
    // site: 13 ms from browser cache inside a bucket, 3,513 ms the moment the
    // bucket rolled over — for data that only changes daily. A build hash
    // changes exactly once per deploy: one cold fetch, then reuse. Same
    // reasoning as ModelPricingHistoryBlock above, which already does this.
    const background=loaded.current; // see AUTO-REFRESH
    fetch("/api/model-pricing-peer-matrix?b="+BUILD,{cache:background?"no-cache":"default"})
      .then(r=>r.ok?r.json():Promise.reject(new Error("HTTP "+r.status)))
      .then(d=>{
        if(cancelled)return;
        if(!d||d.success===false){health.fail();if(!background)setState({phase:"error",data:null,error:d?.error||"Unknown error"});return;}
        loaded.current=true;
        setState({phase:"ready",data:d,error:null});
        health.ok();
      })
      .catch(e=>{if(cancelled)return;health.fail();if(!background)setState({phase:"error",data:null,error:e.message||"Fetch failed"});});
    return()=>{cancelled=true;};
  },[dataTick]);

  const G=GRAN[gran];

  const SegToggle=({value,onChange,options})=>(
    <div style={{display:"inline-flex",border:"0.5px solid #e5e7eb",borderRadius:6,overflow:"hidden",background:"#fff",flexShrink:0}}>
      {options.map(o=>{
        const active=value===o.v;
        return(
          <button key={o.v} onClick={()=>onChange(o.v)}
            style={{fontSize:11,padding:"4px 12px",border:"none",background:active?"#111827":"#fff",color:active?"#fff":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:500}}>
            {o.label}
          </button>
        );
      })}
    </div>
  );

  const header=(
    <>
      <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:4}}>
        <span style={{width:7,height:7,borderRadius:"50%",background:"#0e7490",display:"inline-block"}}/>
        <span style={{fontSize:10,textTransform:"uppercase",letterSpacing:".09em",fontWeight:700,color:"#0e7490"}}>Model Pricing Matrix</span>
      </div>
      <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",gap:12,marginBottom:10,flexWrap:"wrap"}}>
        <div style={{flex:"1 1 auto",minWidth:0}}>
          <div style={{fontSize:16,fontWeight:700,color:"#111827",lineHeight:1.3}}>Model Pricing by Provider</div>
          <div style={{fontSize:11,color:"#9ca3af",marginTop:3}}>
            {gran==="month"
              ?"Month-aligned price per token comparison across comparable model classes — real pricing history only."
              :"Quarter-aligned price per token comparison across comparable model classes — real pricing history only."}
          </div>
        </div>
        <SegToggle value={gran} onChange={setGran} options={[{v:"quarter",label:"Quarterly"},{v:"month",label:"Monthly"}]}/>
      </div>
    </>
  );

  if(state.phase==="loading"){
    return(<div style={{marginBottom:16}}>{header}<div style={{...S.card}}><Shimmer rows={6}/></div></div>);
  }
  if(state.phase==="error"){
    return(
      <div style={{marginBottom:16}}>{header}
        <div style={{background:"#fff",border:"0.5px dashed #fca5a5",borderRadius:10,padding:"14px 16px"}}>
          <div style={{fontSize:12,color:"#991b1b",fontWeight:500}}>Pricing matrix temporarily unavailable</div>
        </div>
      </div>
    );
  }

  const data=state.data;
  const periods=(data?.[G.periodsKey]||[]);
  const allReps=(data?.reps||[]);
  // Filter out reps that have no upstream data in the CURRENT granularity —
  // happens when an entire candidate list whiffs (e.g. provider has no
  // Legacy variants in the upstream window). Per spec: don't render an
  // all-`—` row.
  const reps=allReps.filter(rep=>{
    if(rep.hasData===false)return false;
    const hasAnyInput =Object.values(rep[G.price.input] ||{}).some(v=>v!=null);
    const hasAnyOutput=Object.values(rep[G.price.output]||{}).some(v=>v!=null);
    return hasAnyInput||hasAnyOutput;
  });
  const frontierRef=(data?.frontierReference||[]);
  const externalCatalog=data?.externalCatalog||null;
  const coverage=data?.coverage||null;
  const yoyAvailable=coverage?coverage[G.yoyAvailableKey]!==false:true;
  if(!periods.length||!reps.length){
    return(
      <div style={{marginBottom:16}}>{header}
        <div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:10,padding:"14px 16px"}}>
          <div style={{fontSize:12,color:"#111827",fontWeight:500}}>Matrix populates as upstream historical pricing data becomes available</div>
          <div style={{fontSize:11,color:"#6b7280",marginTop:3}}>This view filters pricepertoken.com's historical pricing API to comparable peer models per provider.</div>
        </div>
      </div>
    );
  }

  const fmtPrice=v=>{
    if(v==null||!isFinite(v))return"—";
    if(v>=10)return"$"+v.toFixed(2);
    if(v>=1) return"$"+v.toFixed(2);
    return "$"+v.toFixed(3);
  };
  // Pricing change colors are INVERTED from the growth table convention:
  // a price drop is favorable for the buyer (green), a price hike is
  // cost pressure (red). Magnitude format mirrors finance: negatives in
  // parentheses, positives prefixed with +.
  const fmtChange=v=>{
    if(v==null||!isFinite(v))return<span style={{color:"#d1d5db"}}>—</span>;
    const pct=v*100;
    const str=pct<0?"("+Math.abs(pct).toFixed(1)+"%)":(pct>0?"+":"")+pct.toFixed(1)+"%";
    const color=pct>0?"#dc2626":pct<0?"#059669":"#6b7280";
    return <span style={{color}}>{str}</span>;
  };

  // Where the source changed what it reports, drawn as the same dashed rule
  // the GPU matrix uses, through both tables.
  const boundaryIdx=modelBasisBoundaryIndex([...reps,...frontierRef],[G.price.input,G.price.output],periods);
  const bStyle=i=>finBoundaryStyle(i===boundaryIdx);

  const STICKY_BG="#f3f4f6";
  const STICKY_SHADOW="2px 0 0 #e5e7eb, 6px 0 6px -4px rgba(17,24,39,0.08)";
  const FIRST_COL_W=260;
  const COL_W=110;
  const stickyFirstBase={position:"sticky",left:0,background:STICKY_BG,boxShadow:STICKY_SHADOW,minWidth:FIRST_COL_W,maxWidth:FIRST_COL_W,width:FIRST_COL_W};
  const stickySectionBase={position:"sticky",left:0,background:STICKY_BG};
  const thMain={textAlign:"right",padding:"5px 10px",fontSize:10,color:"#6b7280",fontWeight:600,whiteSpace:"nowrap",minWidth:COL_W};
  const thFirst={...stickyFirstBase,textAlign:"left",padding:"5px 10px",fontSize:10,color:"#6b7280",fontWeight:600,whiteSpace:"nowrap",zIndex:3};
  const tdMain={textAlign:"right",padding:"4px 10px",fontSize:12,color:"#111827",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace",whiteSpace:"nowrap",minWidth:COL_W};
  const tdDim ={textAlign:"right",padding:"4px 10px",fontSize:12,color:"#6b7280",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace",whiteSpace:"nowrap",minWidth:COL_W};
  const tdFirst={...stickyFirstBase,textAlign:"left",padding:"6px 10px 6px 18px",fontSize:11,whiteSpace:"nowrap",zIndex:2};
  const sectionTh={...stickySectionBase,textAlign:"left",padding:"10px 10px 4px",fontSize:11,color:"#111827",fontWeight:700,textDecoration:"underline",textUnderlineOffset:"3px",zIndex:1};

  const periodHeaderCells=(bg)=>periods.map((p,i)=>(
    <th key={p.id} style={{...thMain,...(bg?{background:bg}:null),...bStyle(i)}}>
      {periodIdToLabel(p.id,gran)}
      {p.partial&&<span style={{marginLeft:3,fontSize:8,color:"#b45309",fontWeight:500}}>{G.partialBadge}</span>}
    </th>
  ));

  const renderSectionRow=(label,note)=>(
    <tr key={"sec-"+label}>
      <td style={sectionTh}>
        {label}
        {note&&<div style={{fontWeight:400,fontSize:9,color:"#9ca3af",textDecoration:"none",marginTop:1,whiteSpace:"normal",lineHeight:1.35}}>{note}</div>}
      </td>
      {periods.map((p,i)=>(<td key={p.id} style={{padding:"10px 10px 4px",background:"#f3f4f6",minWidth:COL_W,...bStyle(i)}}/>))}
    </tr>
  );
  const renderModelLabel=rep=>{
    const matchedSummary=(rep.matchedModels||[]).length
      ? rep.matchedModels.length+" upstream variant"+(rep.matchedModels.length===1?"":"s")+" matched: "+rep.matchedModels.join(", ")
      : "no upstream model matched";
    // Listings that matched the name but that the source prices as a
    // separate SKU, each with the evidence — left out of every figure.
    const setAside=(rep.setAsideModels||[]).map(s=>"Left out "+s.model+" — "+s.reason);
    return(
      <td style={tdFirst} title={[matchedSummary,...setAside].join("\n")}>
        <div style={{lineHeight:1.25}}>
          <div style={{fontWeight:600,color:"#111827"}}>{rep.label}</div>
          <div style={{fontSize:10,color:"#9ca3af",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}>{rep.modelDisplay}</div>
        </div>
      </td>
    );
  };
  const renderPriceRow=(rep,metricKey)=>(
    <tr key={metricKey+"-"+rep.key}>
      {renderModelLabel(rep)}
      {periods.map((p,i)=>{
        const val=rep[metricKey]?.[p.id];
        const basis=rep.priceBasis?.[metricKey]?.[p.id];
        const after=val!=null&&!!basis&&basis!=="origin";
        // The Methodology note under this table promises that "a price reported
        // after it carries a †". It was promised and never drawn: the marker
        // existed but only the PROVIDER matrix rendered it, so a reader hunted
        // for a symbol that was not there while pre- and post-change levels sat
        // in one row with nothing distinguishing them — a change of measure
        // reading as a price move. A legend with no marker is the same fault as
        // a marker with no legend.
        const why=afterChangeTitle(basis,rep.basisExcludedObs?.[metricKey]?.[p.id])
          ||(val==null?"No price for this model in "+p.label+".":undefined);
        return(
          <td key={p.id} style={{...tdMain,...bStyle(i)}} title={why}
              // A missing price must not read as a dead cell when the reason is known.
              >
            {val==null
              ?<span style={{color:"#9ca3af",borderBottom:"1px dotted #d1d5db",cursor:"help"}}>{fmtPrice(val)}</span>
              :<>{fmtPrice(val)}{after&&afterChangeMark()}</>}
          </td>
        );
      })}
    </tr>
  );
  // A refused change is named, with its reason on hover — never a bare dash,
  // which would read as "no data". Two refusals: the source changed what it
  // reports, or the two periods share no listing of the model (the change
  // would compare different listings). Same amber tag as measureChangedTag.
  const listingChangedTag=()=><span style={{color:"#b45309",fontSize:9,fontWeight:600,whiteSpace:"nowrap"}}>listing&nbsp;changed</span>;
  // YoY needs the same period a year earlier, and the source's history only
  // starts at earliestDateObserved: every period before yoyStart has no
  // year-ago price by construction. Said once on the section row and on hover,
  // so a run of dashes reads as "not yet possible" rather than "missing".
  const historyStart=data.earliestDateObserved||null;
  const historyStartPid=historyStart?(gran==="month"?historyStart.slice(0,7):historyStart.slice(0,4)+"-Q"+(Math.floor((+historyStart.slice(5,7)-1)/3)+1)):null;
  const hasYearAgo=pid=>{const ya=finYearPriorPeriodId(pid);return!!historyStartPid&&!!ya&&ya>=historyStartPid;};
  const yoyStart=periods.find(p=>hasYearAgo(p.id))||null;
  const noYearAgoWhy=historyStart
    ?"No year-ago price to compare with: the source's price history starts "+historyStart+"."
    :null;
  const isYoY=key=>key===G.yoy.input||key===G.yoy.output;
  const renderChangeRow=(rep,key)=>(
    <tr key={key+"-"+rep.key}>
      {renderModelLabel(rep)}
      {periods.map((p,i)=>{
        const val=rep[key]?.[p.id];
        const measureWhy=val==null?rep.measureChanged?.[key]?.[p.id]:null;
        const listingWhy=val==null&&!measureWhy?rep.listingChanged?.[key]?.[p.id]:null;
        // A change taken across the source's change of reporting, linked at its
        // exact factor, says so on hover.
        const linkedWhy=val!=null?rep.linkedChange?.[key]?.[p.id]:null;
        const why=measureWhy||listingWhy||linkedWhy||(val==null&&isYoY(key)&&!hasYearAgo(p.id)?noYearAgoWhy:null);
        return(<td key={p.id} style={{...tdDim,...bStyle(i)}} title={why||undefined}>{measureWhy?measureChangedTag():listingWhy?listingChangedTag():fmtChange(val)}</td>);
      })}
    </tr>
  );
  const spacerRow=k=>(<tr key={k}><td colSpan={periods.length+1} style={{height:8,background:"#f9fafb"}}></td></tr>);

  return(
    <div style={{marginBottom:16}}>
      {header}
      <div style={{border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden",background:"#f9fafb"}}>
        <div style={{overflowX:"auto"}}>
          <table style={{width:"100%",borderCollapse:"separate",borderSpacing:0,background:"#f3f4f6",minWidth:FIRST_COL_W+COL_W*periods.length}}>
            <thead>
              <tr>
                <th style={thFirst}></th>
                {periodHeaderCells()}
              </tr>
            </thead>
            <tbody>
              {renderSectionRow("Input Price / 1M Tokens")}
              {reps.map(rep=>renderPriceRow(rep,G.price.input))}

              {spacerRow("sp1")}

              {renderSectionRow("Output Price / 1M Tokens")}
              {reps.map(rep=>renderPriceRow(rep,G.price.output))}

              {spacerRow("sp2")}

              {renderSectionRow(G.chgLabel+" Price Change (input)")}
              {reps.map(rep=>renderChangeRow(rep,G.chg.input))}

              {spacerRow("sp3")}

              {renderSectionRow(G.chgLabel+" Price Change (output)")}
              {reps.map(rep=>renderChangeRow(rep,G.chg.output))}

              {spacerRow("sp4")}

              {renderSectionRow("YoY Price Change (input)",
                !yoyAvailable
                  ?"No comparator yet — upstream history starts "+(data.earliestDateObserved||"mid-2025")+", so no full "+G.bucketWord+" has a year-ago pair. Populates automatically."
                  :yoyStart&&yoyStart!==periods[0]
                    ?"Starts "+periodIdToLabel(yoyStart.id,gran)+" — the source's history begins "+historyStart+", so earlier "+G.bucketWord+"s have no year-ago price."
                    :null)}
              {reps.map(rep=>renderChangeRow(rep,G.yoy.input))}

              {spacerRow("sp5")}

              {renderSectionRow("YoY Price Change (output)",
                !yoyAvailable?"Same coverage limit as YoY input above."
                  :yoyStart&&yoyStart!==periods[0]?"Same start as YoY input above.":null)}
              {reps.map(rep=>renderChangeRow(rep,G.yoy.output))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Frontier Reference by Period — which model was each provider's
         frontier in each period AND what it cost there. The customer's
         "the frontier today is not the same model as 12 quarters ago" point
         is answered here without contaminating the fixed-rep math above.
         Because the underlying model changes between periods, the change row
         measures the cost of the frontier MOVING, not a provider repricing
         one model — that distinction is called out in the subtitle. */}
      {frontierRef.length>0&&(
        <div style={{marginTop:12,marginBottom:6}}>
          <div style={{fontSize:11,fontWeight:700,color:"#374151",lineHeight:1.3}}>Frontier Reference by Period</div>
          <div style={{fontSize:10,color:"#9ca3af",marginTop:2,marginBottom:6,lineHeight:1.45}}>Reference only: the highest-tier model observed per provider in each period, and its price there. Auto-detected from the upstream catalog by model line and version — new releases appear here on their own, with no code change, and each period keeps whatever was frontier at the time. The model changes between periods, so the change rows show what the frontier costs as it moves — not a provider repricing one model. Read the matrix above for same-model repricing.</div>
          {/* Current frontier per provider + parser drift. Drift is the
             signal that a provider has adopted a naming scheme the detector
             does not recognize — surfaced rather than silently narrowing
             what the table can see, which is how the previous hand-kept
             priority list went months out of date unnoticed. */}
          {(()=>{
            const current=frontierRef.filter(r=>r.currentFrontier).map(r=>r.providerLabel.replace(" / Gemini","")+": "+r.currentFrontier.display);
            const drift=frontierRef.filter(r=>(r.unclassifiedModels||[]).length>0);
            if(!current.length&&!drift.length)return null;
            return(
              <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap",marginTop:-2,marginBottom:7}}>
                {current.length>0&&<span style={{fontSize:10,color:"#6b7280"}}>Current frontier — <b style={{color:"#374151",fontWeight:600}}>{current.join(" · ")}</b></span>}
                {drift.length>0&&(
                  <span title={drift.map(r=>r.providerLabel+": "+r.unclassifiedModels.join(", ")).join(" | ")}
                    style={{fontSize:10,fontWeight:500,padding:"2px 7px",borderRadius:3,background:"#fef3c7",color:"#92400e"}}>
                    {drift.reduce((n,r)=>n+r.unclassifiedModels.length,0)} unrecognized model name{drift.reduce((n,r)=>n+r.unclassifiedModels.length,0)===1?"":"s"} — review detector
                  </span>
                )}
              </div>
            );
          })()}
          <div style={{border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden",background:"#fafafa"}}>
            <div style={{overflowX:"auto"}}>
              <table style={{width:"100%",borderCollapse:"separate",borderSpacing:0,background:"#fafafa",minWidth:FIRST_COL_W+COL_W*periods.length}}>
                <thead>
                  <tr>
                    <th style={{...thFirst,background:"#fafafa"}}></th>
                    {periodHeaderCells("#fafafa")}
                  </tr>
                </thead>
                <tbody>
                  {[
                    {label:"Frontier Model",         kind:"label"},
                    {label:"Input Price / 1M",       kind:"price",  key:G.frontierPrice.input},
                    {label:"Output Price / 1M",      kind:"price",  key:G.frontierPrice.output},
                    {label:G.chgLabel+" Change (input)", kind:"change", key:G.frontierChg.input},
                  ].map(section=>(
                    <Fragment key={"fsec-"+section.label}>
                      <tr>
                        <td style={{...sectionTh,background:"#fafafa"}}>{section.label}</td>
                        {periods.map((p,i)=>(<td key={p.id} style={{padding:"10px 10px 4px",background:"#fafafa",minWidth:COL_W,...bStyle(i)}}/>))}
                      </tr>
                      {frontierRef.map(row=>(
                        <tr key={"ref-"+section.label+"-"+row.providerSlug}>
                          <td style={{...tdFirst,background:"#fafafa"}}>
                            <div style={{lineHeight:1.25,fontWeight:600,color:"#111827"}}>{row.providerLabel}</div>
                          </td>
                          {periods.map((p,i)=>{
                            const cell=row[G.frontierCells]?.[p.id];
                            if(section.kind==="label"){
                              const variantsTitle=cell?.matchedVariants?.length
                                ? cell.matchedVariants.length+" upstream variant"+(cell.matchedVariants.length===1?"":"s")+" matched: "+cell.matchedVariants.join(", ")
                                : undefined;
                              return(
                                <td key={p.id} title={variantsTitle} style={{textAlign:"right",padding:"6px 10px",fontSize:11,color:cell?"#374151":"#d1d5db",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace",whiteSpace:"nowrap",minWidth:COL_W,...bStyle(i)}}>
                                  {cell?cell.display:"—"}
                                </td>
                              );
                            }
                            const val=row[section.key]?.[p.id];
                            if(section.kind==="price"){
                              const basis=row.priceBasis?.[section.key]?.[p.id];
                              return(
                                <td key={p.id} style={{...tdMain,...bStyle(i)}} title={afterChangeTitle(basis)}>
                                  {fmtPrice(val)}
                                </td>
                              );
                            }
                            const why=val==null?row.measureChanged?.[section.key]?.[p.id]:null;
                            const linkedWhy=val!=null?row.linkedChange?.[section.key]?.[p.id]:null;
                            return(
                              <td key={p.id} style={{...tdDim,...bStyle(i)}} title={why||linkedWhy||undefined}>
                                {why?measureChangedTag():fmtChange(val)}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      <div style={{fontSize:10,color:"#9ca3af",lineHeight:1.5,marginTop:6}}>
        <b style={{color:"#6b7280",fontWeight:600}}>Methodology:</b> Prices use pricepertoken historical model-level rows, averaged by {G.bucketWord} and shown as $/1M tokens. {G.chgLabel}/YoY compare only valid full historical periods; {G.partialBadge} growth is suppressed. Fixed representative models keep growth math comparable; the Frontier Reference shows how the latest frontier label — and its price — change by period. Alternate-billing SKUs (<code style={{fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}>:batch</code>, <code style={{fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}>:beta</code>, <code style={{fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}>:thinking</code>) and sibling product lines (GPT-5 Pro vs GPT-5, <code style={{fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}>-customtools</code>, <code style={{fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace"}}>-fast</code>) are excluded from every average — each would otherwise register as a price move when only the upstream catalog changed. Each row is priced from the model's own listing; a dated snapshot the source prices differently from the model itself is a separate SKU and is left out (hover the model name), and {G.chgLabel}/YoY compare only the listings both periods carry, so a listing arriving or leaving never reads as a price move. Firecrawl is used only as an advisory model-discovery signal, never for pricing math.
        {data.measureBreaks?.summary&&<> Where the source changed what it reports mid-history (the dashed rule), each period averages one measure only, and a price reported after it carries a <sup style={{color:"#6b7280",fontWeight:700}}>&dagger;</sup>. {G.chgLabel}/YoY across the change compare like with like: each model the change moved is compared at its reported price times the exact factor of the change (hover the cell). Only a model first listed after it cannot be linked, and reads <span style={{color:"#6b7280",fontWeight:600}}>measure changed</span>.</>}
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════
   TAB: Model Pricing
   Two internal subtabs (matches GPU Hardware Pricing's pill bar):
     1) Pricing Matrix          — existing matrix + signal + ppt embed
     2) Quality / Value Scatter — live reverse-proxy of sanand0.github.io/llmpricing
═══════════════════════════════════════════════════════ */
function ModelPricingTab(){
  const[subtab,setSubtab]=useState("matrix");
  return(
    <>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
        <div style={{display:"flex",alignItems:"center",gap:8}}>
          <Pill text="Model Pricing · pricepertoken.com + LLM Pricing scatter" bg="#ecfeff" color="#0e7490"/>
        </div>
      </div>

      {/* Subtab switcher — same pattern + visual weight as GPU Hardware Pricing */}
      <div style={{display:"flex",gap:4,marginBottom:14,borderBottom:"0.5px solid #e5e7eb",paddingBottom:0}}>
        {[
          {id:"matrix", label:"Pricing Matrix",          sub:"peer-pair table · signal · live ppt embed"},
          {id:"scatter",label:"Quality / Value Scatter", sub:"ELO × input-token cost · live · sanand0 llmpricing"},
        ].map(t=>{
          const active=subtab===t.id;
          return(
            <button key={t.id} onClick={()=>setSubtab(t.id)}
              style={{fontSize:12,padding:"8px 16px",border:"none",borderBottom:active?"2px solid #111827":"2px solid transparent",marginBottom:-1,background:"transparent",color:active?"#111827":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:active?600:500,display:"flex",flexDirection:"column",alignItems:"flex-start",gap:1}}>
              <span>{t.label}</span>
              <span style={{fontSize:9,fontWeight:400,color:active?"#6b7280":"#9ca3af",textTransform:"lowercase"}}>{t.sub}</span>
            </button>
          );
        })}
      </div>

      {subtab==="matrix"
        ? <ModelPricingMatrixSubtab/>
        : <LLMPricingScatterSubtab/>
      }
    </>
  );
}

/* Pricing Matrix subtab — the existing Model Pricing layout
   (matrix → signal → live ppt embed). The quarterly history block that used to
   sit between the signal and the embed now has a tab of its own; see
   PricingHistoryTab. Nothing else about this subtab changed. */
function ModelPricingMatrixSubtab(){
  const[err,setErr]=useState(false);
  const bucket=useEmbedBucket();
  return(
    <>
      <ModelPricingMatrixTable/>
      <PricingShareSignalBlock/>
      {err?(
        <div style={{background:"#f9fafb",border:"1px dashed #d1d5db",borderRadius:8,padding:"32px 16px",textAlign:"center"}}>
          <div style={{fontSize:13,color:"#6b7280",fontWeight:500}}>Model pricing embed temporarily unavailable</div>
          <button onClick={()=>setErr(false)}
            style={{marginTop:10,fontSize:11,padding:"5px 14px",border:"0.5px solid #d1d5db",borderRadius:6,background:"#fff",color:"#374151",cursor:"pointer",fontFamily:"inherit"}}>
            Retry
          </button>
        </div>
      ):(
        <div style={{borderRadius:8,overflow:"hidden",border:"0.5px solid #e5e7eb",background:"#fff"}}>
          <iframe
            src={"/api/pricepertoken-proxy?v="+bucket}
            title="Price Per Token — Model Pricing"
            loading="lazy"
            onError={()=>setErr(true)}
            style={{border:0,display:"block",width:"100%",height:"calc(100vh - 240px)",minHeight:700}}
          />
        </div>
      )}
      <div style={{fontSize:10,color:"#9ca3af",marginTop:6}}>
        Source: pricepertoken.com · per-token LLM API pricing across 300+ models · updated daily
      </div>
    </>
  );
}

/* Quality / Value Scatter subtab — live clipped iframe over the sanand0
   llmpricing scatter (?quality=overall by default). The reverse-proxy at
   /api/llmpricing-proxy/[[path]] handles the HTML shell and all asset/data
   relative URLs (script.js, README.md, elo.csv, narrative.json) so the chart
   renders entirely through our origin. Trailing slash on the iframe src is
   intentional: it makes every relative URL the page emits land back on the
   same proxy. */
function LLMPricingScatterSubtab(){
  const[err,setErr]=useState(false);
  const bucket=useEmbedBucket();
  return(
    <>
      <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:4}}>
        <span style={{width:7,height:7,borderRadius:"50%",background:"#0e7490",display:"inline-block"}}/>
        <span style={{fontSize:10,textTransform:"uppercase",letterSpacing:".09em",fontWeight:700,color:"#0e7490"}}>Model Pricing · live quality/value scatter</span>
      </div>
      <div style={{marginBottom:10}}>
        <div style={{fontSize:16,fontWeight:700,color:"#111827",lineHeight:1.3}}>LLM Pricing Quality / Value Scatter</div>
        <div style={{fontSize:11,color:"#6b7280",marginTop:3}}>
          Live model quality vs pricing comparison using ELO score and input-token cost.
        </div>
      </div>

      {err?(
        <div style={{background:"#f9fafb",border:"1px dashed #d1d5db",borderRadius:8,padding:"32px 16px",textAlign:"center"}}>
          <div style={{fontSize:13,color:"#6b7280",fontWeight:500}}>LLM pricing scatter temporarily unavailable.</div>
          <button onClick={()=>setErr(false)}
            style={{marginTop:10,fontSize:11,padding:"5px 14px",border:"0.5px solid #d1d5db",borderRadius:6,background:"#fff",color:"#374151",cursor:"pointer",fontFamily:"inherit"}}>
            Retry
          </button>
        </div>
      ):(
        <div style={{borderRadius:8,overflow:"hidden",border:"0.5px solid #e5e7eb",background:"#fff"}}>
          <iframe
            src={"/api/llmpricing-proxy/?quality=overall&v="+bucket}
            title="LLM Pricing — Quality / Value Scatter"
            loading="lazy"
            onError={()=>setErr(true)}
            style={{border:0,display:"block",width:"100%",height:"calc(100vh - 280px)",minHeight:640}}
          />
        </div>
      )}
      <div style={{fontSize:10,color:"#9ca3af",marginTop:6}}>
        External live proxy · source: sanand0.github.io/llmpricing · directional quality/value comparison, not a filed financial metric.
      </div>
    </>
  );
}

/* ═══════════════════════════════════════════════════════
   TAB: GPU Hardware Pricing (getdeploying.com reverse-proxy embed
   + /api/gpu-hardware-pricing-data parsed-data summary)
═══════════════════════════════════════════════════════ */

// Strategic SKU order for the comparison table. Matches decision-weight
// (H/B class trainers first, then mid-training + inference workhorses).
// Must stay name-for-name identical to GPU_TRACKED_SKUS in
// functions/api/_gpu-tracked-skus.js: that list decides which SKUs the server
// fetches board power for. A name here that is missing there renders a blank
// $/kW cell; a name there that is missing here fetches a detail page nobody
// shows. They are separate files because functions/ is not in the client
// bundle's module graph.
const GPU_STRATEGIC_ORDER=[
  "Nvidia H100","Nvidia H200","Nvidia B200","Nvidia GB200",
  "Nvidia A100","Nvidia L40S",
];
// KPI cards want just the cheapest by SKU — uses same canonical names.
const GPU_KPI_SKUS=["Nvidia H100","Nvidia H200","Nvidia B200","Nvidia A100"];

// What a blank $/kW-hr cell says on hover, keyed by the status the endpoint
// reports per row. The endpoint decides WHICH state a row is in — it is the only
// place that knows whether a card's page was read — and this only words it.
// Every blank used to say "no rated board power published for this card", which
// was false for most of them: they had not been read yet.
const KW_BLANK_REASON={
  pending:"Waiting to be read. The source refuses bulk fetching, so rated power is read a few cards at a time and this card's turn has not come yet. Nothing is estimated in the meantime.",
  unpublished:"getdeploying's page for this card gives no rated board power that can be paired with this price, so the cell is left blank rather than estimated. The page is checked again periodically.",
  failed:"The last attempt to read this card's rated power failed: the source refused, did not answer in time, or returned a page that could not be read. It is retried automatically; nothing is estimated in the meantime.",
  no_page:"The source's listing links no page for this card, so its rated power cannot be read.",
};
// A response built before statuses existed carries none. Say only what is true
// of every such blank rather than guessing which state it was in.
const KW_BLANK_UNKNOWN="Rated power is not available for this card in this response.";

function fmtUSD(v){
  if(v==null||!isFinite(v))return"—";
  if(v<1)return"$"+v.toFixed(2);
  if(v<10)return"$"+v.toFixed(2);
  return"$"+v.toFixed(2);
}

function GPUHardwarePricingTab(){
  const[err,setErr]=useState(false);
  const[data,setData]=useState(null);
  const[loadErr,setLoadErr]=useState(false);
  const[hist,setHist]=useState(null);       // daily
  const[histErr,setHistErr]=useState(false);
  const[qHist,setQHist]=useState(null);     // quarter-close (operational)
  const[qHistErr,setQHistErr]=useState(false);
  const[fHist,setFHist]=useState(null);     // financial (period-average)
  const[fHistErr,setFHistErr]=useState(false);
  const[histView,setHistView]=useState("quarter");   // quarter | daily (inside Infra subtab)
  const[gpuSubtab,setGpuSubtab]=useState("financial"); // "financial" default per investor framing

  const {dataTick}=useContext(DataRefreshContext);
  // Per series: true once that series has real figures on screen.
  const loaded=useRef({data:false,hist:false,qHist:false,fHist:false});
  // Per series, when its figures last arrived (see AUTO-REFRESH).
  const hData=useUpdateHealth(),hHist=useUpdateHealth(),hQHist=useUpdateHealth(),hFHist=useUpdateHealth();
  useEffect(()=>{
    let cancelled=false;
    // Each series refreshes on its own (see AUTO-REFRESH). Once a series has
    // loaded, a failed refresh leaves it on screen rather than raising that
    // series' error; a success always clears a prior error, so a page whose
    // first load failed heals itself on the next tick.
    const load=(name,url,ok,set,setErr,health)=>{
      const background=loaded.current[name];
      fetch(url,{cache:background?"no-cache":"default"})
        .then(r=>r.ok?r.json():Promise.reject(r.status))
        .then(j=>{
          if(cancelled)return;
          if(ok(j)){
            loaded.current[name]=true;set(j);setErr(false);
            // A listing the server answered from its last good copy goes on
            // screen, labelled with its capture time, but it is not an update:
            // it must not reset the clock or move the header's timestamp.
            if(j.stale)health.fail();else health.ok();
          }else{
            health.fail();
            if(!background)setErr(true);
          }
        })
        .catch(()=>{if(cancelled)return;health.fail();if(!background)setErr(true);});
    };
    // Build-hash keyed for the same reason as the peer matrix above. This one
    // answers with max-age=300, so a returning reader inside five minutes is
    // served from browser cache instead of re-running the upstream scrape.
    load("data","/api/gpu-hardware-pricing-data?b="+BUILD,j=>j&&j.ok,setData,setLoadErr,hData);
    load("hist","/api/gpu-hardware-pricing-history?window=60",j=>j&&j.success,setHist,setHistErr,hHist);
    load("qHist","/api/gpu-hardware-pricing-history?view=quarter&window=400",j=>j&&j.success,setQHist,setQHistErr,hQHist);
    load("fHist","/api/gpu-hardware-pricing-history?view=financial&window=400",j=>j&&j.success,setFHist,setFHistErr,hFHist);
    return()=>{cancelled=true;};
  },[dataTick]);

  // Whether the listing on screen is current is ONE question with one answer,
  // and every place that says "live" reads it from here. Not current when the
  // server fell back to its last good copy (it marks that `stale`), or when
  // this page has not managed to refresh it for a while. Either way the time
  // shown is the listing's own capture time, not when this page received it.
  const listingOld=!!data&&(data.stale===true||hData.behind);
  // Where the daily GPU price history ends, when it has stopped short of today:
  // stated as a plain date range in the header, so the history is never taken
  // for a current reading. The server decides when it counts as stopped.
  const gdq=fHist?.dataQuality;
  // The investor views read getdeploying's weekly history when it loads (see
  // functions/api/_gpu-weekly-history.js); the wording follows the source.
  const gpuWeekly=fHist?.source?.kind==="getdeploying-weekly";
  const gpuThrough=gdq?.gpuFeedStale?gdq.latestGPUObservationDate:gdq?.priceFieldStale?gdq.latestPricedObservationDate:null;
  const listingAt=data?Date.parse(data.fetchedAt):NaN;

  return(
    <>
      <style>{`@keyframes gpupulse{0%,100%{opacity:1}50%{opacity:.4}}`}</style>

      {/* Page header — rendered once, above the subtab switcher */}
      <div style={{marginBottom:10}}>
        <div style={{fontSize:16,fontWeight:700,color:"#111827",lineHeight:1.3}}>GPU Hardware Pricing</div>
        <div style={{fontSize:11,color:"#9ca3af",marginTop:3}}>
          {gpuSubtab==="forward"
            ? <>Market-implied forward curve · <b style={{color:"#6b7280",fontWeight:600}}>Polymarket</b> prediction markets, settling on the <b style={{color:"#6b7280",fontWeight:600}}>Ornn OCPI</b> index</>
            : <>Two lenses on the same strategic GPU basket · {gpuWeekly?"price history":"daily snapshots"} {gpuThrough?"from":"since"} <b style={{color:"#6b7280",fontWeight:600}}>{fHist?.trackingSinceRealDate||"—"}</b>
              {gpuThrough&&<>{" to "}<b style={{color:"#6b7280",fontWeight:600}}>{gpuThrough}</b></>}
              {gpuWeekly&&<>{" · "}source: <a href="https://getdeploying.com/gpus" target="_blank" rel="noopener noreferrer" style={{color:"#6b7280"}}>GetDeploying</a> (CC BY 4.0)</>}</>
          }
        </div>
      </div>

      {/* Subtab switcher */}
      <div style={{display:"flex",gap:4,marginBottom:14,borderBottom:"0.5px solid #e5e7eb",paddingBottom:0}}>
        {[
          {id:"financial",label:"Financial Correlation",sub:"period averages · QoQ · YoY"},
          {id:"infra",    label:"Infra Monitoring",     sub:(listingOld?"last captured pricing":"live pricing")+" · quarter-close · operational history"},
          {id:"forward",  label:"Compute Forward Curve", sub:"market-implied · Polymarket odds"},
        ].map(t=>{
          const active=gpuSubtab===t.id;
          return(
            <button key={t.id} onClick={()=>setGpuSubtab(t.id)}
              style={{fontSize:12,padding:"8px 16px",border:"none",borderBottom:active?"2px solid #111827":"2px solid transparent",marginBottom:-1,background:"transparent",color:active?"#111827":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:active?600:500,display:"flex",flexDirection:"column",alignItems:"flex-start",gap:1}}>
              <span>{t.label}</span>
              <span style={{fontSize:9,fontWeight:400,color:active?"#6b7280":"#9ca3af",textTransform:"lowercase"}}>{t.sub}</span>
            </button>
          );
        })}
      </div>

      {gpuSubtab==="financial"&&<GPUFinancialSubtab fHist={fHist} fHistErr={fHistErr}/>}
      {gpuSubtab==="infra"&&<GPUInfraMonitoringSubtab
            data={data} loadErr={loadErr}
            listingOld={listingOld} listingAt={listingAt}
            histView={histView} setHistView={setHistView}
            qHist={qHist} qHistErr={qHistErr}
            hist={hist} histErr={histErr}
            embedErr={err} setEmbedErr={setErr}
          />}
      {gpuSubtab==="forward"&&<GPUForwardCurveSubtab/>}
    </>
  );
}

/* ═══════════════════════════════════════════════════════
   SUBTAB: Financial Correlation (investor lens)
   - No live KPI cards (those are infra monitoring)
   - Period averages only · QoQ · YoY
   - Primary rows (B200/H200/H100) always visible
   - Secondary rows (A100/GB200/L40S) behind "Show more" expansion
═══════════════════════════════════════════════════════ */
function GPUFinancialSubtab({fHist,fHistErr}){
  const weekly=fHist?.source?.kind==="getdeploying-weekly";
  return(
    <>
      {/* Section label */}
      <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:4}}>
        <span style={{width:7,height:7,borderRadius:"50%",background:"#1d4ed8",display:"inline-block"}}/>
        <span style={{fontSize:10,textTransform:"uppercase",letterSpacing:".09em",fontWeight:700,color:"#1d4ed8"}}>Investor lens — financial correlation</span>
      </div>

      {/* Title + subtitle */}
      <div style={{marginBottom:12}}>
        <div style={{fontSize:14,fontWeight:700,color:"#111827",lineHeight:1.3}}>Period-average GPU pricing for equity correlation</div>
        <div style={{fontSize:11,color:"#9ca3af",marginTop:3}}>
          {weekly
            ?"Mean of the weekly on-demand median $/hr across providers, by calendar period — one measure throughout, no estimates."
            :"Arithmetic mean of the daily headline price by calendar period — real historical GPU pricing only, no estimates."}
        </div>
      </div>

      {/* Financial matrix */}
      <GPUFinancialCorrelationBlock fHist={fHist} fHistErr={fHistErr}/>
    </>
  );
}

/* ═══════════════════════════════════════════════════════
   SUBTAB: Compute Forward Curve (market-implied lens)
   - GPU selector (H100 / H200 / B200 / B300)
   - Ornn OCPI settled spot + 3-mo history (solid) sweeping into the
     Polymarket-implied forward path to the furthest month Polymarket lists
     (Dec 2028 as of late 2026; it rolls forward on its own) (dashed median), with a
     p25–p75 likely-range band. Everything is fetched + computed server-side by
     /api/gpu-forward-curve; the forward is MARKET-IMPLIED, not a guarantee, and
     low-confidence (thin far-month) points are drawn distinctly, never invented.
═══════════════════════════════════════════════════════ */
const FWD_GPUS=[{id:"H100",label:"H100"},{id:"H200",label:"H200"},{id:"B200",label:"B200"},{id:"B300",label:"B300"}];
const FWD_SPOT_COLOR="#111827";   // real settled index (Ornn, licensed only)
const FWD_IMPLIED_COLOR="#2563eb"; // market-implied forward
const FWD_ACTUAL_COLOR="#0d9488"; // GetDeploying actual rental price (free stand-in)
const FWD_HIST_COLORS=["#64748b","#94a3b8","#cbd5e1"]; // past curves, recent→older

function fwdMoney(v,dp=2){return v==null||!isFinite(v)?"—":"$"+Number(v).toFixed(dp);}
// "YYYY-MM" of the current UTC month. A month before it has ended and is no
// longer a forward price, whatever copy of the curve (edge, browser, last-good)
// still carries it.
function fwdCurMonth(){const d=new Date();return d.getUTCFullYear()+"-"+String(d.getUTCMonth()+1).padStart(2,"0");}
function fwdWhen(iso){
  const t=Date.parse(iso||"");
  if(!isFinite(t))return null;
  const d=new Date(t);
  return d.toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric",timeZone:"UTC"})+", "+String(d.getUTCHours()).padStart(2,"0")+":"+String(d.getUTCMinutes()).padStart(2,"0")+" UTC";
}
function fwdVol(v){
  if(v==null||!isFinite(v)||v<=0)return "—";
  if(v>=1e9)return "$"+(v/1e9).toFixed(1)+"B";
  if(v>=1e6)return "$"+(v/1e6).toFixed(1)+"M";
  if(v>=1e3)return "$"+(v/1e3).toFixed(0)+"K";
  return "$"+v.toFixed(0);
}
function fwdNiceTicks(max,count){
  if(!(max>0))return [0];
  const raw=max/count;
  const mag=Math.pow(10,Math.floor(Math.log10(raw)));
  const norm=raw/mag;
  const step=(norm<1.5?1:norm<3?2:norm<7?5:10)*mag;
  const ticks=[];
  for(let v=0;v<=max+step*0.5;v+=step)ticks.push(+v.toFixed(6));
  return ticks;
}

function ForwardCurveChart({data,movement}){
  const [hover,setHover]=useState(null);
  const wrapRef=useRef(null);
  const W=880,H=360,pL=52,pR=18,pT=18,pB=44;

  const hist=(data&&data.history)||[];
  const spot=data&&data.spot;
  const fwd=((data&&data.forward)||[]).filter(f=>f.median!=null);
  // Free GetDeploying "actual" rental-price line (recent weeks), when present.
  const actual=data&&data.actual;
  const actualPts=(actual&&Array.isArray(actual.points))?actual.points.slice(-16):[];
  const actualAnchor=actualPts.length?actualPts[actualPts.length-1]:null;
  // Past curves rebuilt from Polymarket history (most-recent first), faded behind.
  const mvSnaps=(movement&&movement.available&&Array.isArray(movement.snapshots))?movement.snapshots:[];

  // X domain: earliest actual → last implied month.
  const dateTs=d=>Date.parse(d+"T00:00:00Z");
  const xDates=[...hist.map(h=>h.date),...(spot?[spot.date]:[]),...actualPts.map(a=>a.date),...fwd.map(f=>f.date)];
  if(xDates.length<2||!fwd.length){
    return <div style={{fontSize:12,color:"#6b7280",padding:"28px 8px",textAlign:"center"}}>Not enough data to draw the curve yet.</div>;
  }
  const xTs=xDates.map(dateTs);
  const xMin=Math.min(...xTs),xMax=Math.max(...xTs);

  // Y domain from 0 to a nice round top above the highest band edge.
  const yRaw=[
    ...hist.map(h=>h.value),
    ...(spot?[spot.value]:[]),
    ...actualPts.map(a=>a.value),
    ...fwd.map(f=>f.median),
    ...fwd.filter(f=>f.p75!=null).map(f=>f.p75),
    ...mvSnaps.flatMap(s=>(s.points||[]).map(p=>p.median)),
  ].filter(v=>v!=null&&isFinite(v));
  const yTop=Math.max(...yRaw)*1.08;
  const ticks=fwdNiceTicks(yTop,4);
  const yMax=ticks[ticks.length-1]||yTop;

  const xOf=d=>pL+(W-pL-pR)*((dateTs(d)-xMin)/((xMax-xMin)||1));
  const yOf=v=>(H-pB)-(H-pB-pT)*(v/(yMax||1));

  // Solid actual line ends at the spot point; the dashed implied line starts there.
  const solid=hist.slice();
  if(spot&&(!hist.length||spot.date>hist[hist.length-1].date))solid.push({date:spot.date,value:spot.value});
  const anchor=solid.length?solid[solid.length-1]:(spot?{date:spot.date,value:spot.value}:null);
  const dashed=anchor?[{date:anchor.date,value:anchor.value},...fwd.map(f=>({date:f.date,value:f.median}))]:fwd.map(f=>({date:f.date,value:f.median}));
  const poly=pts=>pts.map(p=>xOf(p.date).toFixed(1)+","+yOf(p.value).toFixed(1)).join(" ");

  // p25–p75 band across the forward months that have both edges.
  const bandPts=fwd.filter(f=>f.p25!=null&&f.p75!=null);
  const top=bandPts.map(f=>xOf(f.date).toFixed(1)+","+yOf(f.p75).toFixed(1));
  const bot=bandPts.slice().reverse().map(f=>xOf(f.date).toFixed(1)+","+yOf(f.p25).toFixed(1));
  const bandAll=[...top,...bot];
  const bandPath=bandAll.length>=3?("M"+bandAll[0]+"L"+bandAll.slice(1).join("L")+"Z"):null;

  // Where thin / low-confidence months begin — shaded, so a reader sees the
  // far end is uncertain rather than reading it as a precise forecast.
  const firstLowIdx=fwd.findIndex(f=>!f.confident);
  let lowStartX=null;
  if(firstLowIdx>=0){
    const prev=fwd[firstLowIdx-1];
    lowStartX=prev?(xOf(prev.date)+xOf(fwd[firstLowIdx].date))/2:xOf(fwd[firstLowIdx].date);
  }

  // Year gridlines.
  const years=[];
  for(let y=new Date(xMin).getUTCFullYear()+1;y<=new Date(xMax).getUTCFullYear();y++)years.push(y);

  const onMove=e=>{
    const rect=wrapRef.current&&wrapRef.current.getBoundingClientRect();
    if(!rect)return;
    const px=e.clientX-rect.left;
    const vbx=px/rect.width*W;
    let bi=-1,bd=1e9;
    fwd.forEach((f,i)=>{const d=Math.abs(xOf(f.date)-vbx);if(d<bd){bd=d;bi=i;}});
    if(bi>=0&&bd<=36)setHover({i:bi,px,py:(e.clientY-rect.top)});
    else setHover(null);
  };

  const hv=hover?fwd[hover.i]:null;

  return(
    <div ref={wrapRef} style={{position:"relative",width:"100%"}} onMouseMove={onMove} onMouseLeave={()=>setHover(null)}>
      <svg viewBox={"0 0 "+W+" "+H} style={{display:"block",width:"100%",aspectRatio:`${W} / ${H}`,overflow:"visible"}}>
        <defs>
          <pattern id="fwdHatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" fill="#f3f4f6"/>
            <line x1="0" y1="0" x2="0" y2="6" stroke="#d1d5db" strokeWidth="1"/>
          </pattern>
        </defs>

        {/* thin / low-confidence region */}
        {lowStartX!=null&&(
          <g>
            <rect x={lowStartX} y={pT} width={(W-pR)-lowStartX} height={(H-pB)-pT} fill="url(#fwdHatch)" opacity="0.55"/>
            <text x={lowStartX+5} y={pT+11} fontSize="8.5" fill="#9ca3af" fontWeight="600">thin liquidity →</text>
          </g>
        )}

        {/* horizontal gridlines + $ labels */}
        {ticks.map((t,i)=>(
          <g key={"y"+i}>
            <line x1={pL} y1={yOf(t)} x2={W-pR} y2={yOf(t)} stroke="#eceff3" strokeWidth="1"/>
            <text x={pL-6} y={yOf(t)+3} fontSize="9" fill="#9ca3af" textAnchor="end">{t>=10?"$"+t.toFixed(0):"$"+t.toFixed(1)}</text>
          </g>
        ))}

        {/* year gridlines */}
        {years.map(y=>(
          <g key={"x"+y}>
            <line x1={xOf(y+"-01-01")} y1={pT} x2={xOf(y+"-01-01")} y2={H-pB} stroke="#eceff3" strokeWidth="1"/>
            <text x={xOf(y+"-01-01")} y={H-pB+14} fontSize="9" fill="#9ca3af" textAnchor="middle">{y}</text>
          </g>
        ))}
        <line x1={pL} y1={H-pB} x2={W-pR} y2={H-pB} stroke="#d1d5db" strokeWidth="0.75"/>

        {/* "today" divider between settled spot and implied forward */}
        {anchor&&(
          <g>
            <line x1={xOf(anchor.date)} y1={pT} x2={xOf(anchor.date)} y2={H-pB} stroke="#cbd5e1" strokeWidth="1" strokeDasharray="2 3"/>
            <text x={xOf(anchor.date)-4} y={pT-4} fontSize="8.5" fill="#6b7280" textAnchor="end" fontWeight="600" paintOrder="stroke" stroke="#fff" strokeWidth="3" strokeLinejoin="round">spot</text>
            <text x={xOf(anchor.date)+4} y={pT-4} fontSize="8.5" fill={FWD_IMPLIED_COLOR} textAnchor="start" fontWeight="600" paintOrder="stroke" stroke="#fff" strokeWidth="3" strokeLinejoin="round">implied →</text>
          </g>
        )}

        {/* p25–p75 band */}
        {bandPath&&<path d={bandPath} fill={FWD_IMPLIED_COLOR} opacity="0.12"/>}

        {/* past curves (rebuilt from Polymarket history) — faded, behind current */}
        {mvSnaps.map((s,si)=>{
          const pts=(s.points||[]).filter(p=>p.median!=null).map(p=>({date:p.date,value:p.median})).sort((a,b)=>a.date<b.date?-1:1);
          if(pts.length<2)return null;
          return <polyline key={"mv"+si} points={poly(pts)} fill="none" stroke={FWD_HIST_COLORS[si%FWD_HIST_COLORS.length]} strokeWidth="1.5" strokeDasharray="4 3" opacity="0.9" strokeLinecap="round" strokeLinejoin="round"/>;
        })}

        {/* GetDeploying actual rental price (solid teal, recent weeks) */}
        {actualPts.length>1&&(
          <polyline points={poly(actualPts)} fill="none" stroke={FWD_ACTUAL_COLOR} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
        )}

        {/* implied forward (dashed median) */}
        <polyline points={poly(dashed)} fill="none" stroke={FWD_IMPLIED_COLOR} strokeWidth="2" strokeDasharray="6 4" strokeLinecap="round" strokeLinejoin="round"/>

        {/* settled spot history (solid) — Ornn, licensed only */}
        <polyline points={poly(solid)} fill="none" stroke={FWD_SPOT_COLOR} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>

        {/* actual → implied divider (when the actual line stands in for the gated spot) */}
        {!anchor&&actualAnchor&&(
          <g>
            <line x1={xOf(actualAnchor.date)} y1={pT} x2={xOf(actualAnchor.date)} y2={H-pB} stroke="#cbd5e1" strokeWidth="1" strokeDasharray="2 3"/>
            <text x={xOf(actualAnchor.date)-4} y={pT-4} fontSize="8.5" fill={FWD_ACTUAL_COLOR} textAnchor="end" fontWeight="600" paintOrder="stroke" stroke="#fff" strokeWidth="3" strokeLinejoin="round">actual</text>
            <text x={xOf(actualAnchor.date)+4} y={pT-4} fontSize="8.5" fill={FWD_IMPLIED_COLOR} textAnchor="start" fontWeight="600" paintOrder="stroke" stroke="#fff" strokeWidth="3" strokeLinejoin="round">implied →</text>
          </g>
        )}
        {actualAnchor&&<circle cx={xOf(actualAnchor.date)} cy={yOf(actualAnchor.value)} r="3.5" fill={FWD_ACTUAL_COLOR} stroke="#fff" strokeWidth="1.2"><title>{"Actual on-demand median "+fwdMoney(actualAnchor.value)+"/GPU-hr (GetDeploying, "+actualAnchor.date+")"}</title></circle>}

        {/* forward month markers — filled = confident, hollow+dashed = thin */}
        {fwd.map((f,i)=>(
          <circle key={"m"+i} cx={xOf(f.date)} cy={yOf(f.median)}
            r={hover&&hover.i===i?5:(f.confident?3.4:4)}
            fill={f.confident?FWD_IMPLIED_COLOR:"#fff"}
            stroke={FWD_IMPLIED_COLOR} strokeWidth={f.confident?1:1.4}
            strokeDasharray={f.confident?"":"2.5 1.5"}>
            <title>{f.label+": implied "+fwdMoney(f.median)+"/GPU-hr"+(f.p25!=null?" (range "+fwdMoney(f.p25)+"–"+fwdMoney(f.p75)+")":"")+(f.confident?"":" · thin liquidity")}</title>
          </circle>
        ))}

        {/* spot point */}
        {anchor&&<circle cx={xOf(anchor.date)} cy={yOf(anchor.value)} r="4" fill={FWD_SPOT_COLOR} stroke="#fff" strokeWidth="1.2"/>}

        {/* hover guide */}
        {hv&&<line x1={xOf(hv.date)} y1={pT} x2={xOf(hv.date)} y2={H-pB} stroke={FWD_IMPLIED_COLOR} strokeWidth="0.75" opacity="0.4"/>}
      </svg>

      {/* hover tooltip */}
      {hv&&(
        <div style={{position:"absolute",left:Math.min(hover.px+12,(wrapRef.current?wrapRef.current.clientWidth:W)-172),top:Math.max(hover.py-10,0),width:160,pointerEvents:"none",background:"#111827",color:"#fff",borderRadius:8,padding:"8px 10px",fontSize:11,lineHeight:1.5,boxShadow:"0 4px 14px rgba(0,0,0,0.18)",zIndex:5}}>
          <div style={{fontWeight:700,fontSize:12,marginBottom:2}}>{hv.label}</div>
          <div>Implied <b>{fwdMoney(hv.median)}</b>/GPU-hr</div>
          {hv.p25!=null&&<div style={{color:"#cbd5e1"}}>Likely range {fwdMoney(hv.p25)} – {fwdMoney(hv.p75)}</div>}
          <div style={{color:"#cbd5e1"}}>Volume {fwdVol(hv.volume)} · {hv.nStrikes} strikes</div>
          {!hv.confident&&<div style={{color:"#fbbf24",marginTop:2}}>thin liquidity — median shown, range wide</div>}
        </div>
      )}
    </div>
  );
}

/* Table view of the same forward curve — month, implied median, likely range,
   traded volume and a confidence tag. Polymarket-derived figures only; the
   settled-spot row appears solely when Ornn is licensed on (never when gated). */
function ForwardCurveTable({data,movement}){
  const gated=data.ornnGated===true;
  const actual=data&&data.actual;
  const rows=(data.forward||[]);
  // "How it's moved" columns: the same implied median on earlier dates.
  const snaps=(movement&&movement.available&&Array.isArray(movement.snapshots))?movement.snapshots:[];
  const snapMaps=snaps.map(s=>{const m={};for(const p of (s.points||[]))if(p.median!=null)m[p.month]=p.median;return m;});
  const th={textAlign:"right",padding:"7px 12px",fontSize:9.5,textTransform:"uppercase",letterSpacing:".05em",color:"#9ca3af",fontWeight:700,borderBottom:"1px solid #e5e7eb",whiteSpace:"nowrap"};
  const thL={...th,textAlign:"left"};
  const td={textAlign:"right",padding:"7px 12px",fontSize:12.5,color:"#111827",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace",whiteSpace:"nowrap"};
  const tdL={textAlign:"left",padding:"7px 12px",fontSize:12.5,color:"#111827",fontWeight:600,whiteSpace:"nowrap"};
  if(!rows.length)return <div style={{fontSize:12,color:"#6b7280",padding:"20px 8px",textAlign:"center"}}>No implied forward months to show yet.</div>;
  return(
    <div style={{overflowX:"auto"}}>
      <table style={{width:"100%",borderCollapse:"collapse",fontFamily:"inherit"}}>
        <thead>
          <tr>
            <th style={thL}>Month</th>
            <th style={th}>Implied median</th>
            {snaps.map((s,si)=><th key={"sh"+si} style={{...th,color:FWD_HIST_COLORS[si%FWD_HIST_COLORS.length]}}>{s.label}</th>)}
            <th style={th}>Likely range (p25–p75)</th>
            <th style={th}>Volume</th>
            <th style={{...th,textAlign:"center"}}>Liquidity</th>
          </tr>
        </thead>
        <tbody>
          {!gated&&data.spot&&(
            <tr style={{background:"#f9fafb"}}>
              <td style={tdL}>Spot · today <span style={{fontWeight:400,color:"#9ca3af",fontSize:10}}>{data.spot.date}</span></td>
              <td style={{...td,fontWeight:700}}>{fwdMoney(data.spot.value)}</td>
              {snaps.map((s,si)=><td key={"ss"+si} style={{...td,color:"#d1d5db"}}>—</td>)}
              <td style={{...td,color:"#d1d5db"}}>—</td>
              <td style={{...td,color:"#d1d5db"}}>—</td>
              <td style={{...td,textAlign:"center",fontSize:10,color:"#6b7280"}}>settled</td>
            </tr>
          )}
          {gated&&actual&&(
            <tr style={{background:"#f0fdfa"}}>
              <td style={tdL}>Actual · today <span style={{fontWeight:400,color:"#9ca3af",fontSize:10}}>{actual.latest.date}</span></td>
              <td style={{...td,fontWeight:700,color:FWD_ACTUAL_COLOR}}>{fwdMoney(actual.latest.value)}</td>
              {snaps.map((s,si)=><td key={"as"+si} style={{...td,color:"#d1d5db"}}>—</td>)}
              <td style={{...td,color:"#d1d5db"}}>—</td>
              <td style={{...td,color:"#d1d5db"}}>—</td>
              <td style={{...td,textAlign:"center",fontSize:10,color:FWD_ACTUAL_COLOR}}>GetDeploying</td>
            </tr>
          )}
          {rows.map(f=>(
            <tr key={f.month} style={{borderTop:"1px solid #f3f4f6"}}>
              <td style={tdL}>{f.label}</td>
              <td style={{...td,fontWeight:700,color:FWD_IMPLIED_COLOR}}>{fwdMoney(f.median)}</td>
              {snapMaps.map((m,si)=><td key={"sv"+si} style={{...td,color:"#94a3b8"}}>{m[f.month]!=null?fwdMoney(m[f.month]):"—"}</td>)}
              <td style={{...td,color:"#374151"}}>{f.p25!=null&&f.p75!=null?fwdMoney(f.p25)+" – "+fwdMoney(f.p75):"—"}</td>
              <td style={{...td,color:"#6b7280"}}>{fwdVol(f.volume)}</td>
              <td style={{...td,textAlign:"center"}}>
                {f.confident
                  ? <span style={{fontSize:9.5,fontWeight:600,color:"#059669",background:"#f0fdf4",padding:"2px 9px",borderRadius:10}}>confident</span>
                  : <span style={{fontSize:9.5,fontWeight:600,color:"#b45309",background:"#fffbeb",padding:"2px 9px",borderRadius:10}}>thin</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function GPUForwardCurveSubtab(){
  const {dataTick}=useContext(DataRefreshContext);
  const health=useUpdateHealth();
  const [gpu,setGpu]=useState("H100");
  const [view,setView]=useState("chart"); // chart | table
  const [data,setData]=useState(null);
  const [err,setErr]=useState(false);
  const loaded=useRef({});
  const [showHist,setShowHist]=useState(false); // overlay past curves
  const [movement,setMovement]=useState(null);
  const [histLoading,setHistLoading]=useState(false);
  const histRef=useRef({}); // cached movement per gpu

  useEffect(()=>{
    let cancelled=false;
    const bg=!!loaded.current[gpu];
    fetch("/api/gpu-forward-curve?gpu="+gpu+"&b="+BUILD,{cache:bg?"no-cache":"default"})
      .then(r=>r.ok?r.json():Promise.reject(r.status))
      .then(j=>{
        if(cancelled)return;
        if(j&&j.gpu){loaded.current[gpu]=true;setData(j);setErr(false);if(j.stale||j.partial)health.fail();else health.ok();}
        else{health.fail();if(!bg)setErr(true);}
      })
      .catch(()=>{if(cancelled)return;health.fail();if(!bg)setErr(true);});
    return()=>{cancelled=true;};
  },[gpu,dataTick]);

  // "How the curve has moved" is heavy, so fetch it lazily — only once the
  // reader turns the overlay on — and cache per GPU.
  useEffect(()=>{
    if(!showHist)return;
    if(histRef.current[gpu]){setMovement(histRef.current[gpu]);return;}
    let cancelled=false;
    setHistLoading(true);setMovement(null);
    fetch("/api/gpu-forward-curve?gpu="+gpu+"&history=1&b="+BUILD,{cache:"default"})
      .then(r=>r.ok?r.json():Promise.reject(r.status))
      .then(j=>{if(cancelled)return;const mv=(j&&j.movement)?j.movement:{available:false};histRef.current[gpu]=mv;setMovement(mv);})
      .catch(()=>{if(cancelled)return;setMovement({available:false,note:"couldn't load history"});})
      .finally(()=>{if(!cancelled)setHistLoading(false);});
    return()=>{cancelled=true;};
  },[showHist,gpu]);

  const showing=data&&data.gpu===gpu;
  // Months that have already ended are dropped before anything reads the curve.
  const cur=fwdCurMonth();
  const curve=showing?{...data,forward:(data.forward||[]).filter(f=>!f.month||f.month>=cur)}:null;
  const fwd=showing?(curve.forward.filter(f=>f.median!=null)):[];
  const first=fwd.length?fwd[0]:null;
  const last=fwd.length?fwd[fwd.length-1]:null;
  const gated=showing&&data.ornnGated===true;
  const spotVal=showing&&data.spot?data.spot.value:null;
  const actual=showing&&data.actual?data.actual:null; // free GetDeploying actual
  // The decline is measured from the real spot when Ornn is licensed on, else
  // from the nearest implied month (Polymarket) when the spot is gated off.
  const anchorVal=spotVal!=null?spotVal:(first?first.median:null);
  const changePct=(anchorVal!=null&&last&&last.median!=null&&anchorVal>0)?((last.median-anchorVal)/anchorVal*100):null;

  return(
    <>
      {/* Section label */}
      <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:4}}>
        <span style={{width:7,height:7,borderRadius:"50%",background:FWD_IMPLIED_COLOR,display:"inline-block"}}/>
        <span style={{fontSize:10,textTransform:"uppercase",letterSpacing:".09em",fontWeight:700,color:FWD_IMPLIED_COLOR}}>Market-implied — compute forward curve</span>
      </div>

      {/* Title */}
      <div style={{marginBottom:12}}>
        <div style={{fontSize:14,fontWeight:700,color:"#111827",lineHeight:1.3}}>Polymarket-implied forward curve for Nvidia GPU rental</div>
      </div>

      {/* GPU selector */}
      <div style={{display:"flex",gap:4,marginBottom:12}}>
        {FWD_GPUS.map(g=>{
          const active=gpu===g.id;
          return(
            <button key={g.id} onClick={()=>setGpu(g.id)} aria-pressed={active}
              style={{fontSize:12,padding:"6px 16px",border:"0.5px solid "+(active?FWD_IMPLIED_COLOR:"#e5e7eb"),borderRadius:8,background:active?FWD_IMPLIED_COLOR:"#fff",color:active?"#fff":"#374151",cursor:"pointer",fontFamily:"inherit",fontWeight:active?600:500}}>
              {g.label}
            </button>
          );
        })}
      </div>

      {err&&!showing&&(
        <div style={{...S.card,fontSize:12,color:"#b91c1c",background:"#fef2f2",border:"0.5px solid #fecaca"}}>
          Couldn't load the forward curve for {gpu}. It will retry on the next refresh.
        </div>
      )}

      {!data&&!err&&<div style={{...S.card}}><Shimmer rows={6}/></div>}

      {showing&&(
        <>
          {/* KPI chips — the spot chip becomes a licensing-pending placeholder
              when Ornn is gated off, so no Ornn value is ever displayed. */}
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(180px,1fr))",gap:8,marginBottom:gated?8:12}}>
            {!gated
              ? <KBox label="Spot · Ornn OCPI" value={fwdMoney(spotVal)} sub={(data.spot?data.spot.date:"—")+" · settled $/GPU-hr"} bg="#f3f4f6" fg="#111827"/>
              : actual
                ? <KBox label="Actual · GetDeploying" value={fwdMoney(actual.latest.value)} sub={actual.latest.date+" · on-demand median (comparable, not Ornn)"} bg="#f0fdfa" fg={FWD_ACTUAL_COLOR}/>
                : <KBox label="Spot · Ornn OCPI" value="licensing pending" sub="omitted until data licence is in place" bg="#f3f4f6" fg="#9ca3af"/>}
            <KBox label={last?("Implied "+last.label+" · median"):"Implied · median"} value={last?fwdMoney(last.median):"—"} sub={last?(last.confident?"middle-50% "+fwdMoney(last.p25)+"–"+fwdMoney(last.p75):"thin liquidity · range "+fwdMoney(last.p25)+"–"+fwdMoney(last.p75)):"—"} bg="#eff6ff" fg={FWD_IMPLIED_COLOR}/>
            <KBox label={"Implied move to "+(last?last.label:"furthest month")} value={changePct==null?"—":(changePct>0?"+":"")+changePct.toFixed(0)+"%"} sub={last?((gated?(first?first.label:"near"):"spot")+" → "+last.label+" (median)"):"—"} bg={changePct!=null&&changePct<0?"#f0fdf4":"#fef2f2"} fg={changePct!=null&&changePct<0?"#059669":"#dc2626"}/>
          </div>
          {/* Chart / Table */}
          <div style={{...S.card,padding:"12px 14px 10px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8,gap:10,flexWrap:"wrap"}}>
              <span style={{fontSize:12,fontWeight:600,color:"#374151"}}>{data.label} · {gated?(actual?"actual → implied forward":"implied forward"):"spot → implied forward"} <span style={{fontWeight:400,color:"#9ca3af"}}>· $/GPU-hour</span></span>
              <div style={{display:"flex",alignItems:"center",gap:8,flexShrink:0}}>
                <button onClick={()=>setShowHist(h=>!h)} aria-pressed={showHist}
                  style={{fontSize:11,padding:"5px 12px",borderRadius:8,border:"0.5px solid "+(showHist?FWD_IMPLIED_COLOR:"#e5e7eb"),background:showHist?"#eff6ff":"#fff",color:showHist?FWD_IMPLIED_COLOR:"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:showHist?600:500,display:"inline-flex",alignItems:"center",gap:6}}>
                  {histLoading&&showHist?<Spin size={10} color={FWD_IMPLIED_COLOR}/>:<span style={{fontSize:12,lineHeight:1}}>⟲</span>}
                  How it&rsquo;s moved
                </button>
                <div style={{display:"inline-flex",border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden"}}>
                  {[{id:"chart",label:"Chart"},{id:"table",label:"Table"}].map(v=>{
                    const active=view===v.id;
                    return(
                      <button key={v.id} onClick={()=>setView(v.id)} aria-pressed={active}
                        style={{fontSize:11,padding:"5px 15px",border:"none",background:active?FWD_IMPLIED_COLOR:"#fff",color:active?"#fff":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:active?600:500}}>
                        {v.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
            {(data.stale||data.partial)&&(
              <div style={{fontSize:10,color:"#92400e",background:"#fffbeb",border:"0.5px solid #fde68a",borderRadius:6,padding:"5px 8px",marginBottom:8}}>
                {data.stale
                  ? <>Showing the last good data{fwdWhen(data.asOf)?<> from <b>{fwdWhen(data.asOf)}</b></>:null} — Polymarket could not be reached on the latest refresh. Retrying automatically.</>
                  : <>Some months could not be loaded on the latest refresh — showing the ones that did. Retrying automatically.</>}
              </div>
            )}
            {view==="chart"?<ForwardCurveChart data={curve} movement={showHist?movement:null}/>:<ForwardCurveTable data={curve} movement={showHist?movement:null}/>}
            {view==="table"&&showHist&&(
              <div style={{fontSize:9.5,color:"#9ca3af",marginTop:8,lineHeight:1.5}}>
                {histLoading?"Rebuilding past curves from Polymarket’s odds history…"
                  :(movement&&movement.available?"Extra columns show the same implied median on earlier dates — rebuilt from Polymarket’s odds history (since "+(movement.earliest||"launch")+"). It deepens as more days pass."
                    :"Not enough history yet — these markets are only a few weeks old; the earlier-date columns fill in over the coming weeks.")}
              </div>
            )}
            {/* Legend — chart view only */}
            {view==="chart"&&(
            <>
            <div style={{display:"flex",flexWrap:"wrap",gap:"6px 16px",marginTop:10,fontSize:10.5,color:"#374151"}}>
              {!gated&&<span style={{display:"inline-flex",alignItems:"center",gap:6}}><svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" stroke={FWD_SPOT_COLOR} strokeWidth="2"/></svg>Ornn OCPI settled spot</span>}
              {actual&&<span style={{display:"inline-flex",alignItems:"center",gap:6}}><svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" stroke={FWD_ACTUAL_COLOR} strokeWidth="2"/></svg>actual rental price (GetDeploying)</span>}
              <span style={{display:"inline-flex",alignItems:"center",gap:6}}><svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" stroke={FWD_IMPLIED_COLOR} strokeWidth="2" strokeDasharray="5 3"/></svg>Polymarket-implied (median)</span>
              <span style={{display:"inline-flex",alignItems:"center",gap:6}}><span style={{width:18,height:9,background:FWD_IMPLIED_COLOR,opacity:0.12,borderRadius:2,display:"inline-block"}}/>likely range (p25–p75)</span>
              <span style={{display:"inline-flex",alignItems:"center",gap:6}}><svg width="12" height="12"><circle cx="6" cy="6" r="4" fill="#fff" stroke={FWD_IMPLIED_COLOR} strokeWidth="1.4" strokeDasharray="2.5 1.5"/></svg>thin far-month liquidity</span>
              {showHist&&movement&&movement.available&&(movement.snapshots||[]).map((s,si)=>(
                <span key={"mvl"+si} style={{display:"inline-flex",alignItems:"center",gap:6}}><svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" stroke={FWD_HIST_COLORS[si%FWD_HIST_COLORS.length]} strokeWidth="1.5" strokeDasharray="4 3"/></svg>curve {s.label}</span>
              ))}
            </div>
            {actual&&<div style={{fontSize:9.5,color:"#9ca3af",marginTop:6,lineHeight:1.5}}>The <b style={{color:FWD_ACTUAL_COLOR}}>actual</b> line is GetDeploying&rsquo;s on-demand median rental price — a comparable real-world price, <b>not</b> the Ornn index the market settles on, so the two are related but not an exact match.</div>}
            {showHist&&(
              <div style={{fontSize:9.5,color:"#9ca3af",marginTop:4,lineHeight:1.5}}>
                {histLoading
                  ? "Rebuilding past curves from Polymarket’s odds history…"
                  : (movement&&movement.available
                      ? "Faded lines show where the curve sat on earlier dates — rebuilt from Polymarket’s own odds history (data since "+(movement.earliest||"launch")+"). This view deepens as more days pass."
                      : "Not enough history yet to show how the curve has moved — these markets are only a few weeks old, so this fills in over the coming weeks.")}
              </div>
            )}
            </>
            )}
          </div>

          {/* Footer: as-of + sources + disclaimer */}
          <div style={{marginTop:10,fontSize:10,color:"#9ca3af",lineHeight:1.6}}>
            As of <b style={{color:"#6b7280",fontWeight:600}}>{(data.spot&&data.spot.date)||(data.asOf||"").slice(0,10)||"—"}</b> ·{" "}
            {gated
              ? <>Sources: <a href="https://polymarket.com" target="_blank" rel="noopener noreferrer" style={{color:"#6b7280"}}>Polymarket</a> (implied forward, settling on the Ornn OCPI index){actual?<> · <a href="https://getdeploying.com/gpus" target="_blank" rel="noopener noreferrer" style={{color:"#6b7280"}}>GetDeploying</a> (actual rental price, CC BY 4.0)</>:null}. </>
              : <>Sources: <a href="https://data.ornn.com" target="_blank" rel="noopener noreferrer" style={{color:"#6b7280"}}>Ornn Data — OCPI</a> (settled spot index) · <a href="https://polymarket.com" target="_blank" rel="noopener noreferrer" style={{color:"#6b7280"}}>Polymarket</a> (implied forward). </>}
            Forward prices are derived from prediction-market odds and are market-implied, not a guarantee.
            {data.warnings&&data.warnings.length>0&&<><br/><span style={{color:"#b45309"}}>{data.warnings.join(" · ")}</span></>}
          </div>
        </>
      )}
    </>
  );
}

/* ═══════════════════════════════════════════════════════
   SUBTAB: Infra Monitoring (live market plumbing)
   - Live KPI cards (current spot minimums)
   - Strategic SKU comparison (live lowest / highest $/hr)
   - Operational GPU Pricing History (quarter-close / QTD / daily)
   - Live reverse-proxied getdeploying table
═══════════════════════════════════════════════════════ */
function GPUInfraMonitoringSubtab({data,loadErr,listingOld,listingAt,histView,setHistView,qHist,qHistErr,hist,histErr,embedErr,setEmbedErr}){
  const bucket=useEmbedBucket();
  const rows=data?.rows||[];
  const byName={};
  for(const r of rows)if(!byName[r.gpuModel])byName[r.gpuModel]=r;

  const kpiCards=GPU_KPI_SKUS.map(sku=>{
    const r=byName[sku];
    // No card when the SKU is absent from the feed entirely — an empty card would
    // claim we track something we do not. A SKU that IS in the feed but carries no
    // price keeps its card and shows a dash, so "not tracked" and "tracked,
    // unpriced" stay distinguishable instead of both being silence. Guarding on
    // minPricePerHour is what made all four cards vanish once the source stopped
    // publishing a vendor range.
    if(!r)return null;
    const short=sku.replace(/^Nvidia\s+/i,"");
    const basis=r.dailyBasis?FIN_BASIS_SHORT[r.dailyBasis]:null;
    return{
      // "cheapest" was only true of the old floor measure. The label now names
      // whichever measure the row actually carries.
      sku,label:short+(basis?" "+basis:"")+" $/hr",
      value:fmtUSD(r.dailyPrice),
      // Says what this feed shows, not what the source did: a row can be priceless
      // because the source omitted a price or because the parser missed one, and
      // the two are indistinguishable from here.
      sub:r.dailyPrice==null?"no price in this feed"
        :(r.providerCount?"across "+r.providerCount+" providers":null),
    };
  }).filter(Boolean);

  // The listing gives each model a provider COUNT, never the providers' names,
  // so how many distinct providers there are across models cannot be known
  // from it. "Providers tracked 54+ · across all SKUs" was the single largest
  // count (H100's) wearing a total's label. What the data does support is the
  // widest single listing, named as that.
  const widest=rows.reduce((b,r)=>(r.providerCount||0)>(b?.providerCount||0)?r:b,null);
  const modelCount=rows.length;
  // Every model the source prices, not a shortlist. The feed carries ~107 and
  // the table used to show six of them, which is why the "GPU models tracked"
  // card above could read 107 over a six-row table — and why Nvidia B300, on
  // more providers than GB200, was missing entirely while GB200 was shown.
  //
  // Order still leads with the strategic SKUs, so the rows most people come
  // for stay at the top; everything else follows by class, then by how many
  // providers list it, which is the best available proxy for how real a price
  // is. Models the source carries but does not price are left out and counted
  // underneath rather than padding the table with dashes.
  // The table scrolls inside itself rather than pushing the page down, so its
  // header has to stay put while the body moves. Sticky lives on the cells, not
  // the row — a sticky <tr> does not work — and the bottom rule is an inset
  // shadow because a border on a sticky cell scrolls away with border-collapse.
  // Local to this table: gpuTh is shared with the quarter-close tables, which
  // are short and must not become sticky.
  const stickyTh={...gpuTh,position:"sticky",top:0,zIndex:1,background:"#fafafa",boxShadow:"inset 0 -1px 0 #e5e7eb"};

  const CLASS_ORDER={"Data Center":0,"Workstation":1,"Consumer":2};
  const stratIdx=new Map(GPU_STRATEGIC_ORDER.map((n,i)=>[n,i]));
  const pricedRows=rows.filter(r=>r.dailyPrice!=null);
  const tableRows=[...pricedRows].sort((a,b)=>{
    const sa=stratIdx.has(a.gpuModel)?stratIdx.get(a.gpuModel):1e6;
    const sb=stratIdx.has(b.gpuModel)?stratIdx.get(b.gpuModel):1e6;
    if(sa!==sb)return sa-sb;
    const ca=CLASS_ORDER[a.category]??9, cb=CLASS_ORDER[b.category]??9;
    if(ca!==cb)return ca-cb;
    return (b.providerCount||0)-(a.providerCount||0);
  });
  const unpricedCount=rows.length-pricedRows.length;
  // Counted over the rows actually shown, so the footnote describes this table
  // as it stands rather than promising when it will fill.
  const kwBlank=tableRows.filter(r=>r.pricePerKilowattHour==null).length;
  const kwPending=tableRows.filter(r=>r.boardPowerStatus==="pending").length;
  const kwUnpublished=tableRows.filter(r=>r.boardPowerStatus==="unpublished").length;

  // The source has published this listing as a vendor min-max range and as a single
  // median, and those are different statistics. The column is NAMED from what the
  // rows actually carry rather than hard-coded, so a change of measure renames the
  // column instead of printing a median under a label that says floor. Null when
  // the rows disagree — then each row states its own.
  const tableBases=new Set(tableRows.map(r=>r.dailyBasis).filter(Boolean));
  const tableBasis=tableBases.size===1?Array.from(tableBases)[0]:null;
  const tableBasisHeading=tableBasis
    ?FIN_BASIS_SHORT[tableBasis].replace(/^./,c=>c.toUpperCase())+"\u00a0$/hr"
    :"$/hr";

  return(
    <>
      {/* Section label. Says "live" and pulses only while the listing is
          current (listingOld, decided once in GPUHardwarePricingTab), so the
          heading can never vouch for prices the note below calls old. */}
      <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:4}}>
        <span style={{width:7,height:7,borderRadius:"50%",background:"#0e7490",display:"inline-block",animation:listingOld?"none":"gpupulse 2s infinite"}}/>
        <span style={{fontSize:10,textTransform:"uppercase",letterSpacing:".09em",fontWeight:700,color:"#0e7490"}}>
          {listingOld?"Infra signal — latest captured prices":"Live infra signal — current market plumbing"}
        </span>
      </div>

      {/* Title + subtitle */}
      <div style={{marginBottom:12}}>
        <div style={{fontSize:14,fontWeight:700,color:"#111827",lineHeight:1.3}}>
          {listingOld?"Provider pricing, quarter-close history, and vendor table":"Live provider pricing, quarter-close history, and vendor table"}
        </div>
        <div style={{fontSize:11,color:"#9ca3af",marginTop:3}}>
          {listingOld
            ?"$/hr per SKU across the providers listing it"+(Number.isFinite(listingAt)?", as of "+utcLabel(listingAt):"")
            :"Current $/hr per SKU across the providers listing it"} · operational history uses quarter-close (last real snapshot in quarter).
        </div>
      </div>


      {/* KPI cards */}
      {loadErr?(
        <div style={{background:"#f9fafb",border:"1px dashed #d1d5db",borderRadius:8,padding:"14px 16px",marginBottom:14}}>
          <div style={{fontSize:11,color:"#6b7280"}}>Summary metrics unavailable — parser temporarily offline. Live embed below still loads.</div>
        </div>
      ):!data?(
        <div style={{marginBottom:14}}>
          <Shimmer rows={2}/>
        </div>
      ):(
        <>
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:8,marginBottom:10}}>
            {kpiCards.map(c=>(
              <KBox key={c.sku} label={c.label} value={c.value} sub={c.sub} bg="#ecfeff" fg="#0e7490"/>
            ))}
            <KBox label="Most providers on one GPU" value={widest?.providerCount||"—"} sub={widest?widest.gpuModel+" · not a total across GPUs":null} bg="#f0fdf4" fg="#059669"/>
            <KBox label="GPU models tracked"      value={modelCount||"—"}                       sub="parsed from source" bg="#eff6ff" fg="#1d4ed8"/>
          </div>

          {/* Strategic comparison table */}
          {tableRows.length>0&&(
            <div style={{border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden",marginBottom:14,background:"#fff"}}>
              <div style={{padding:"9px 14px",borderBottom:"0.5px solid #f3f4f6",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <span style={{fontSize:11,fontWeight:600,color:"#111827"}}>All priced GPUs · {tableRows.length}</span>
                <span style={{fontSize:10,color:"#9ca3af"}}>strategic SKUs first, then by class and provider breadth · scroll for all {tableRows.length}</span>
              </div>
              {/* Its own scroll area. At ~98 rows an unbounded table buried
                  everything below it — the history charts, the methodology, the
                  embed — under a screen and a half of consumer GPUs. Capped
                  here, the section keeps its place on the page and the reader
                  scrolls the list where the list is. */}
              <div style={{overflowX:"auto",overflowY:"auto",maxHeight:GPU_TABLE_MAX_HEIGHT,overscrollBehavior:"contain"}}>
                <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                  <thead>
                    <tr style={{background:"#fafafa"}}>
                      <th style={stickyTh}>GPU</th>
                      <th style={stickyTh}>Class</th>
                      <th style={stickyTh}>VRAM</th>
                      <th style={{...stickyTh,textAlign:"right"}} title={tableBasis?"Measured as the "+FIN_BASIS_LABEL[tableBasis]:undefined}>{tableBasisHeading}</th>
                      <th style={{...stickyTh,textAlign:"right"}}
                          title={"Hourly price divided by the card's rated board power, as published by getdeploying. "+
                                 "The price of a unit of installed power capacity — NOT an electricity cost. "+
                                 "Read it per row: the rows are not on one form-factor basis, so this is not an efficiency ranking."}>
                        $/kW&#8209;hr<div style={{fontSize:9,fontWeight:500,color:"#9ca3af",textTransform:"none",letterSpacing:0}}>rated board power</div>
                      </th>
                      <th style={{...stickyTh,textAlign:"right"}}>Providers</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tableRows.map(r=>(
                      <tr key={r.gpuModel} style={{borderTop:"0.5px solid #f3f4f6"}}>
                        <td style={gpuTd}><span style={{fontWeight:600,color:"#111827"}}>{r.gpuModel}</span></td>
                        <td style={{...gpuTd,color:"#9ca3af",fontSize:10}}>{r.category||"—"}</td>
                        <td style={{...gpuTd,color:"#6b7280"}}>{r.vram||"—"}</td>
                        <td style={{...gpuTd,textAlign:"right",color:"#111827",fontWeight:600}}
                            title={r.dailyBasis?"Measured as the "+FIN_BASIS_LABEL[r.dailyBasis]:undefined}>
                          {fmtUSD(r.dailyPrice)}
                          {!tableBasis&&r.dailyBasis&&<div style={{fontSize:9,fontWeight:500,color:r.dailyBasis==="median"?"#1d4ed8":"#9ca3af"}}>{FIN_BASIS_SHORT[r.dailyBasis]}</div>}
                        </td>
                        <td style={{...gpuTd,textAlign:"right",color:"#374151"}}
                            title={r.boardPowerWatts==null
                              ?(KW_BLANK_REASON[r.boardPowerStatus]||KW_BLANK_UNKNOWN)
                              :r.boardPowerWatts+" W rated"+(r.boardPowerVariant?" · "+r.boardPowerVariant:"")+
                               (r.dailyPrice!=null?" · "+fmtUSD(r.dailyPrice)+"/hr":"")}>
                          {r.pricePerKilowattHour!=null?"$"+r.pricePerKilowattHour.toFixed(2):"—"}
                          {r.boardPowerWatts!=null&&(
                            <div style={{fontSize:9,fontWeight:500,color:"#9ca3af"}}>
                              {r.boardPowerWatts}&#8239;W{r.boardPowerVariant?" "+r.boardPowerVariant:""}
                            </div>
                          )}
                        </td>
                        <td style={{...gpuTd,textAlign:"right",color:"#6b7280"}}>{r.providerCount??"—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div style={{padding:"8px 14px",borderTop:"0.5px solid #f3f4f6",fontSize:10,color:"#9ca3af",lineHeight:1.5}}>
                {unpricedCount>0&&<>A further <b style={{color:"#6b7280",fontWeight:600}}>{unpricedCount}</b> {unpricedCount===1?"model is":"models are"} listed
                by the source with no price, and {unpricedCount===1?"is":"are"} not shown. </>}
                {kwBlank>0&&<>Hover a blank $/kW&#8209;hr cell for its reason. </>}
                {kwPending>0&&<><b style={{color:"#6b7280",fontWeight:600}}>{kwPending}</b> of these {tableRows.length} cards
                {kwPending===1?" is still waiting for its":" are still waiting for their"} rated power to be read. The source refuses bulk fetching, so it
                is read a few cards at a time as this table is refreshed from the source, and each location that serves this page
                keeps its own progress — how complete the column is depends on where you are reading from, and there is no set
                time by which it fills. </>}
                {kwUnpublished>0&&<><b style={{color:"#6b7280",fontWeight:600}}>{kwUnpublished}</b>
                {kwUnpublished===1
                  ?" card has no usable rated power on the source's page, so its cell stays blank. "
                  :" cards have no usable rated power on the source's pages, so their cells stay blank. "}</>}
                <b style={{color:"#6b7280",fontWeight:600}}>$/kW&#8209;hr</b> is the hourly price divided by the card's rated
                board power — what a unit of installed power capacity costs to rent. It is <b style={{color:"#6b7280",fontWeight:600}}>not
                an electricity cost</b>. Read each row on its own: board power is a nameplate figure published per card by
                getdeploying, and the card it names differs by row — their H100 figure is the SXM part, their A100 figure the
                PCIe one, and the PCIe H100 draws half what the SXM does. The hourly price alongside it is a median across
                every provider listing that model, PCIe and SXM machines together. So the column compares a blended price
                against one variant's nameplate, and the order it implies is <b style={{color:"#6b7280",fontWeight:600}}>not an
                efficiency ranking</b>.
              </div>
            </div>
          )}
        </>
      )}

      {/* Operational history (quarter-close / QTD bootstrap / daily) */}
      <GPUHistoryShell
        histView={histView} setHistView={setHistView}
        qHist={qHist} qHistErr={qHistErr}
        hist={hist} histErr={histErr}
      />

      {/* Live embed */}
      {embedErr?(
        <div style={{background:"#f9fafb",border:"1px dashed #d1d5db",borderRadius:8,padding:"32px 16px",textAlign:"center"}}>
          <div style={{fontSize:13,color:"#6b7280",fontWeight:500}}>getdeploying GPU pricing live embed temporarily unavailable</div>
          <button onClick={()=>setEmbedErr(false)}
            style={{marginTop:10,fontSize:11,padding:"5px 14px",border:"0.5px solid #d1d5db",borderRadius:6,background:"#fff",color:"#374151",cursor:"pointer",fontFamily:"inherit"}}>
            Retry
          </button>
        </div>
      ):(
        <div style={{borderRadius:8,overflow:"hidden",border:"0.5px solid #e5e7eb",background:"#fff"}}>
          <iframe
            src={"/api/getdeploying-gpus-proxy?v="+bucket}
            title="GetDeploying — GPU Hardware Pricing"
            loading="lazy"
            onError={()=>setEmbedErr(true)}
            style={{border:0,display:"block",width:"100%",height:"calc(100vh - 240px)",minHeight:720}}
          />
        </div>
      )}
      <div style={{fontSize:10,color:"#9ca3af",marginTop:6}}>
        Source: getdeploying.com/gpus (live reverse-proxied embed · summary parsed from SSR HTML)
      </div>
    </>
  );
}

// Roughly ten rows. Enough that the table reads as a list worth scrolling
// rather than a stump, without the section owning the whole viewport.
const GPU_TABLE_MAX_HEIGHT=440;
const gpuTh={textAlign:"left",padding:"7px 12px",fontSize:10,textTransform:"uppercase",letterSpacing:".06em",color:"#6b7280",fontWeight:600};
const gpuTd={padding:"7px 12px",verticalAlign:"middle"};

/* ─── GPU Financial Correlation Block ─────────────────────
   Analyst-worksheet matrix: period-AVERAGE $/hr (not close), with QoQ
   and YoY growth rows directly underneath, quarter-end-month column
   labels (Mar/Jun/Sep/Dec-YY). Uses real-only data; partial periods are
   labeled QTD/MTD; growth cells only populate when both periods have
   real averages. Sits above the existing operational history block. */

// Primary visible rows ordered by generation (A100 oldest → GB200 newest), per
// the customer's investor framing: "from A100 to … Grace Blackwell". A100 is
// promoted from secondary because the customer named it explicitly as a major
// generation marker. AMD MI3xx, Rubin, Groq and other accelerators are NOT
// included here because the upstream getdeploying.com basket does not yet
// track them — adding empty rows would violate "do not include empty future
// rows just to show the names".
const GPU_FIN_PRIMARY_ROWS=[
  {sku:"Nvidia A100",   shortLabel:"A100 40/80GB HBM2e"},
  {sku:"Nvidia H100",   shortLabel:"H100 80GB HBM3"},
  {sku:"Nvidia H200",   shortLabel:"H200 141GB HBM3e"},
  {sku:"Nvidia B200",   shortLabel:"B200 192GB HBM3e"},
  {sku:"Nvidia GB200",  shortLabel:"GB200 (Grace Blackwell)"},
];
const GPU_FIN_SECONDARY_ROWS=[
  {sku:"Nvidia L40S",   shortLabel:"L40S 48GB GDDR6"},
];

/* Illustrative / design-preview values — NOT sourced from live data.
   Rendered only when the user explicitly flips the toggle ON. Never
   persisted to KV, never sent through the real pipeline, never mixed
   with real snapshots. An amber warning banner is shown whenever this
   data is visible. These values were supplied by the operator as a
   layout/shape preview for the Financial Correlation matrix. */
const GPU_FIN_ILLUSTRATIVE_QUARTERS=[
  {period:"2024-Q1", label:"Mar-24"},
  {period:"2024-Q2", label:"Jun-24"},
  {period:"2024-Q3", label:"Sep-24"},
  {period:"2024-Q4", label:"Dec-24"},
  {period:"2025-Q1", label:"Mar-25"},
  {period:"2025-Q2", label:"Jun-25"},
  {period:"2025-Q3", label:"Sep-25"},
  {period:"2025-Q4", label:"Dec-25"},
  {period:"2026-Q1", label:"Mar-26"},
  {period:"2026-Q2", label:"Jun-26"},
];
const GPU_FIN_ILLUSTRATIVE_PRICING={
  "Nvidia B200":[10.00, 2.00, 4.00, 5.00,12.00,10.00,5.00,1.00,2.00,3.53],
  "Nvidia H200":[ 8.00, 7.00, 6.00, 5.00, 4.50, 4.00,2.00,1.75,2.00,2.20],
  "Nvidia H100":[ 4.00, 3.60, 3.00, 2.50, 1.85, 1.75,1.55,1.25,1.75,1.54],
};

/* Synthesize an fHist-shaped payload from the illustrative pricing values.
   Quarterly-only. QoQ = pct change vs period N-1. YoY = pct change vs period
   N-4. Partial flags are always false (these are purely display values, not
   captured snapshots). */
function buildIllustrativeFHist(){
  const qLabels=GPU_FIN_ILLUSTRATIVE_QUARTERS;
  const series={};
  const qoq={};
  const yoy={};
  for(const[sku,values]of Object.entries(GPU_FIN_ILLUSTRATIVE_PRICING)){
    series[sku]=values.map((v,i)=>({
      period:qLabels[i].period,
      label:qLabels[i].label,
      avgMinPricePerHour:v,
      isQTD:false,
      isPartialQuarter:false,
      daysCoveredInQuarter:null,
      quarterDayCount:null,
      coverageRatioWithinQuarter:null,
    }));
    qoq[sku]={};
    yoy[sku]={};
    for(let i=0;i<values.length;i++){
      const cur=values[i];
      const prior=i>0?values[i-1]:null;
      const yoyPrior=i>=4?values[i-4]:null;
      qoq[sku][qLabels[i].period]=(prior!=null&&prior!==0)
        ?+(((cur-prior)/prior)*100).toFixed(1):null;
      yoy[sku][qLabels[i].period]=(yoyPrior!=null&&yoyPrior!==0)
        ?+(((cur-yoyPrior)/yoyPrior)*100).toFixed(1):null;
    }
  }
  return{
    success:true,
    view:"financial",
    include:"illustrative",
    isIllustrative:true,
    trackingSinceRealDate:null,
    quarterly:{labels:qLabels,series,qoq,yoy},
    monthly:{labels:[],series:{},mom:{},yoy:{}}, // not supported in illustrative mode
  };
}

const finTh={textAlign:"right",padding:"5px 10px",fontSize:10,color:"#6b7280",fontWeight:600,whiteSpace:"nowrap"};
const finThRow={textAlign:"left",padding:"5px 10px",fontSize:10,color:"#6b7280",fontWeight:600,whiteSpace:"nowrap"};
const finTd={textAlign:"right",padding:"4px 10px",fontSize:12,color:"#2563eb",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace",whiteSpace:"nowrap"};
const finTdRow={textAlign:"left",padding:"4px 10px",fontSize:11,color:"#111827",fontWeight:600,whiteSpace:"nowrap"};
const finTdDim={textAlign:"right",padding:"4px 10px",fontSize:12,color:"#6b7280",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace",whiteSpace:"nowrap"};
const finSectionTh={textAlign:"left",padding:"10px 10px 4px",fontSize:11,color:"#111827",fontWeight:700,textDecoration:"underline",textUnderlineOffset:"3px"};

function fmtMoney(v){
  if(v==null||!isFinite(v))return"—";
  if(v<1)return"$"+v.toFixed(2);
  return"$"+v.toFixed(2);
}

/* ─── Period-axis helpers ───────────────────────────────────
   The column axis is now continuous (the API emits every calendar period
   from the first observed one through today, including ones with no
   captures at all), so a stalled feed shows up as a visible gap column
   instead of quietly shortening the table. Growth and resilience therefore
   must resolve the *calendar* prior period by id — walking back one array
   slot silently compares across a gap. */
function finPriorPeriodId(periodId){
  if(typeof periodId!=="string")return null;
  const q=/^(\d{4})-Q([1-4])$/.exec(periodId);
  if(q){
    const y=+q[1],n=+q[2];
    return n===1?(y-1)+"-Q4":y+"-Q"+(n-1);
  }
  const m=/^(\d{4})-(\d{2})$/.exec(periodId);
  if(m){
    const y=+m[1],n=+m[2];
    return n===1?(y-1)+"-12":y+"-"+String(n-1).padStart(2,"0");
  }
  return null;
}
// The YoY row's comparator is the period one YEAR back, not the one before
// it. The growth renderer draws both rows, so it has to be told which — using
// the immediate prior for the YoY row attributes an empty cell to whatever
// happened last month, which is how an Aug-26 YoY cell with no Aug-25 to
// compare against ended up reading "measure changed".
function finYearPriorPeriodId(periodId){
  if(typeof periodId!=="string")return null;
  const q=/^(\d{4})-Q([1-4])$/.exec(periodId);
  if(q)return (+q[1]-1)+"-Q"+q[2];
  const m=/^(\d{4})-(\d{2})$/.exec(periodId);
  if(m)return (+m[1]-1)+"-"+m[2];
  return null;
}

// A period is only comparable if it actually carries priced days. The feed
// can deliver provider counts with a null minPricePerHour (which is exactly
// what happened from 2026-07-28 onward), so "we have rows for this month" is
// not the same question as "we have prices for this month".
function finPricedCoverage(rec){
  if(!rec)return null;
  const v=rec.pricedCoverageRatioWithinMonth!=null?rec.pricedCoverageRatioWithinMonth
         :rec.pricedCoverageRatioWithinQuarter!=null?rec.pricedCoverageRatioWithinQuarter:null;
  if(v!=null)return v;
  // Older payloads (and the illustrative preview) predate the priced-coverage
  // fields — fall back to raw coverage so those paths keep rendering.
  const c=rec.coverageRatioWithinMonth!=null?rec.coverageRatioWithinMonth
         :rec.coverageRatioWithinQuarter!=null?rec.coverageRatioWithinQuarter:null;
  return c;
}
function finHasPrice(rec){
  if(!rec)return false;
  if(typeof rec.hasPrice==="boolean")return rec.hasPrice;
  return finPrice(rec)!=null;
}

// The headline price for a period, and how it was measured. The upstream
// listing replaced its min-max range with a single median part-way through
// this history, so a period carries one or the other. The API publishes both
// the number and its basis; older payloads predate the field and fall back
// to the floor, which is what they contained.
function finPrice(rec){
  if(!rec)return null;
  const v=rec.headlinePricePerHour!=null?rec.headlinePricePerHour:rec.avgMinPricePerHour;
  return v!=null&&isFinite(v)?v:null;
}
function finBasis(rec){
  if(!rec)return null;
  if(rec.priceBasis)return rec.priceBasis;
  return finPrice(rec)!=null?"floor":null;
}
const FIN_BASIS_LABEL={median:"median $/hr across providers",floor:"floor of the vendor range (min $/hr)"};
const FIN_BASIS_SHORT={median:"median",floor:"floor (min)"};

/* ─── Price-basis boundary ──────────────────────────────────
   The source changed WHAT IT PUBLISHES on 2026-07-28: a vendor min-max range
   became a single vendor median. The floor of a range and a median are not
   the same measure — H100 read $0.40 as a floor and $3.39 as a median on
   consecutive days — so the step in the price row is a change of units, not
   a market move.

   The matrix used to render both sides of that change as identical blue
   numbers in one row, with the growth cell merely blank. A reader has no way
   to see a units change in a blank cell, so it read as an unexplained jump.
   These helpers find the boundary from the data (never a hard-coded date, so
   the next shape change explains itself) and the render draws a rule at it. */
function finBasisByPeriod(series,periods,rows){
  const out={};
  for(const p of periods){
    let b=null;
    for(const r of rows){
      const rec=finPeriodRec(series,r.sku,p.period);
      const rb=finBasis(rec);
      if(!rb)continue;
      if(b==null)b=rb;
      else if(b!==rb){b="mixed";break;}
    }
    if(b)out[p.period]=b;
  }
  return out;
}
// Index of the first column that sits on a different basis than the column
// before it. The divider is drawn on that column's left edge.
function finBasisBoundaryIndex(basisByPeriod,periods){
  let lastSeen=null;
  for(let i=0;i<periods.length;i++){
    const b=basisByPeriod[periods[i].period];
    if(!b)continue;
    if(lastSeen!=null&&b!==lastSeen)return i;
    lastSeen=b;
  }
  return -1;
}
// Left border marking the boundary column. Applied to every cell in that
// column so the rule runs the full height of the table.
const FIN_BOUNDARY_BORDER="1.5px dashed #b45309";
function finBoundaryStyle(isBoundary){
  return isBoundary?{borderLeft:FIN_BOUNDARY_BORDER}:null;
}

// The one rendering of a refused comparison, shared by every growth cell on
// the page — GPU and model pricing alike. A refused cell must never look like
// an empty one: "no data" and "these two numbers measure different things"
// mean opposite things to a reader, so it is named, in the boundary's amber.
// The reason goes on the cell's title, where the caller has it.
/* The day before an ISO date. The methodology note states the last day of the
   OLD measure, which is the day before the detected change; it used to be the
   literal "2026-07-27", gated on a DERIVED value — correct only for as long as
   the detected date stayed 2026-07-28. */
function dayBefore(iso){
  const d=new Date(iso+"T00:00:00Z");
  if(isNaN(d)) return iso;
  d.setUTCDate(d.getUTCDate()-1);
  return d.toISOString().slice(0,10);
}

function refusalTag(kind){
  return <span style={{color:"#b45309",fontSize:9,fontWeight:600,whiteSpace:"nowrap"}}>
    {kind==="too_few_matched"?<>too&nbsp;few&nbsp;models</>:<>measure&nbsp;changed</>}
  </span>;
}

function measureChangedTag(){
  return <span style={{color:"#b45309",fontSize:9,fontWeight:600,whiteSpace:"nowrap"}}>measure&nbsp;changed</span>;
}

// Marks a model price the source reported after it changed what it reports.
// Same size and weight as the thin-coverage marker, in the boundary's amber.

// Tooltip for a model price cell. basis is the date of the change it was
// reported after (absent on the original measure); left counts observations
// from the other side of the change that the average leaves out.
/* The post-change price marker. MeasureBreakCaption is its legend: its closing
   sentence is "A † marks a price reported after the change." Restored after a merge
   dropped the definition while keeping its call site — see the commit message. */
function afterChangeMark(){
  return <sup style={{color:"#b45309",fontSize:8,fontWeight:700,marginLeft:1}}>&dagger;</sup>;
}

function afterChangeTitle(basis,left){
  const parts=[];
  if(basis)parts.push("As the source reports it after its "+basis+" change — not comparable with figures from before that date.");
  if(left)parts.push(left+" daily observation"+(left===1?"":"s")+" from the other side of the change "+(left===1?"is":"are")+" left out, so this average rests on one measure.");
  return parts.length?parts.join(" "):undefined;
}

// The caption above a model-pricing table when the source changed what it
// reports inside the history. Same neutral amber note as the GPU matrix's
// basis caption — the data is right, it changed units — carrying the
// server's plain-words account of what changed and when.
function MeasureBreakCaption({mb}){
  const s=mb?.summary;
  if(!s)return null;
  // Neutral, not amber: growth is linked across the change now, so this is
  // context for the dagger on later prices, not a warning about the figures.
  return(
    <div role="note" style={{background:"#f9fafb",border:"0.5px solid #e5e7eb",borderRadius:6,padding:"8px 11px",marginBottom:8,fontSize:11,color:"#4b5563",lineHeight:1.55}}>
      <b style={{fontWeight:700}}>{s.headline}</b>{" "}{s.detail}{" "}
      A <sup style={{fontWeight:700}}>&dagger;</sup> marks a price reported after the change.
    </div>
  );
}

// First period column whose rows stand on a different measure from the
// column before — where the dashed rule is drawn. The model-pricing twin of
// finBasisBoundaryIndex, for rows carrying a sparse priceBasis map (absent =
// the original measure). Found from the data on screen, never from a date.
function modelBasisBoundaryIndex(rows,keys,periods){
  let prev=null;
  for(let i=0;i<periods.length;i++){
    let b="origin";
    for(const r of rows)for(const k of keys){
      const x=r?.priceBasis?.[k]?.[periods[i].id];
      if(x&&(b==="origin"||x>b))b=x;
    }
    if(prev!==null&&b!==prev)return i;
    prev=b;
  }
  return -1;
}
function finIsPartial(rec,partialKey){
  if(!rec)return false;
  return !!rec[partialKey];
}
// Below this share of priced days a period average is still shown, but every
// number derived from it is marked — a 10-day April stub is not a month. The
// threshold lives beside the resilience rule so the Excel export marks the
// same periods this table does.
const FIN_LOW_COVERAGE=LOW_PRICED_COVERAGE;

function finPeriodRec(series,sku,periodId){
  const arr=series[sku]||[];
  for(const x of arr)if(x.period===periodId)return x;
  return null;
}
// GPU price growth — color convention is buyer/cost-analysis: a price drop
// is favorable, so negatives render green and increases render red. Same
// inverted convention as the Model Pricing matrix; matches customer spec
// for this tab. (Resilience-signal callout below the growth rows still
// flags "stable/up" GREEN to convey the investor-side ROI read.)
function fmtGrowth(v){
  if(v==null||!isFinite(v))return<span style={{color:"#d1d5db"}}>—</span>;
  const str=v<0?"("+Math.abs(v).toFixed(1)+"%)":(v>0?"+":"")+v.toFixed(1)+"%";
  const color=v>0?"#dc2626":v<0?"#059669":"#6b7280";
  return <span style={{color}}>{str}</span>;
}

function GPUFinancialCorrelationBlock({fHist,fHistErr}){
  const[mode,setMode]=useState("quarter"); // "quarter" default per investor framing
  const[showSecondary,setShowSecondary]=useState(false);
  const[illustrative,setIllustrative]=useState(false);
  const[diagOpen,setDiagOpen]=useState(false); // diagnostics off by default; the
  // illustrative-data toggle is internal-only and lives inside this disclosure
  // so the customer-facing main view never shows fabricated values.
  const[xlsxState,setXlsxState]=useState("idle"); // idle | working | error

  // Illustrative mode overrides the real fHist entirely. Toggle is
  // quarter-only (no monthly illustrative data), so mode is forced to
  // "quarter" while on. Secondary SKUs (A100/GB200/L40S) aren't included
  // in the illustrative payload — the expand button is hidden while on.
  const illFHist=illustrative?buildIllustrativeFHist():null;
  const effFHist=illustrative?illFHist:fHist;
  const effMode=illustrative?"quarter":mode;

  if(!illustrative && fHistErr){
    return(
      <div style={{background:"#f9fafb",border:"1px dashed #d1d5db",borderRadius:8,padding:"14px 16px",marginBottom:14}}>
        <div style={{...S.lbl,color:"#1d4ed8",marginBottom:6}}>Financial correlation view</div>
        <div style={{fontSize:11,color:"#6b7280"}}>Financial view service temporarily unavailable — operational history below still loads.</div>
      </div>
    );
  }
  if(!illustrative && !fHist){
    return(
      <div style={{marginBottom:14}}>
        <div style={{...S.lbl,color:"#1d4ed8",marginBottom:8}}>Financial correlation view</div>
        <Shimmer rows={3}/>
      </div>
    );
  }

  // Excel export. The daily series is fetched on click rather than on mount —
  // it is the largest payload on the page and most sessions never export.
  // A failed daily fetch degrades to a workbook without the raw sheet rather
  // than failing the whole export.
  const onExportXlsx=async()=>{
    if(xlsxState==="working")return;
    setXlsxState("working");
    try{
      let daily=null;
      try{
        const r=await fetch("/api/gpu-hardware-pricing-history?window=400");
        if(r.ok){
          const j=await r.json();
          if(j&&j.success)daily=j;
        }
      }catch(e){/* raw sheet is optional */}
      const skus=[...GPU_FIN_PRIMARY_ROWS,...GPU_FIN_SECONDARY_ROWS];
      const wb=buildGPUPricingWorkbook(effFHist,daily,skus);
      downloadXlsx(gpuWorkbookFilename(effFHist),buildXlsx(wb));
      setXlsxState("idle");
    }catch(e){
      setXlsxState("error");
      setTimeout(()=>setXlsxState("idle"),4000);
    }
  };

  const since=effFHist.trackingSinceRealDate;
  const periods=effMode==="quarter"?(effFHist.quarterly?.labels||[]):(effFHist.monthly?.labels||[]);
  const series=effMode==="quarter"?(effFHist.quarterly?.series||{}):(effFHist.monthly?.series||{});
  const growth=effMode==="quarter"?(effFHist.quarterly?.qoq||{}):(effFHist.monthly?.mom||{});
  const yoy=effMode==="quarter"?(effFHist.quarterly?.yoy||{}):(effFHist.monthly?.yoy||{});
  const growthLabel=effMode==="quarter"?"QoQ Growth":"MoM Growth";
  const partialKey=effMode==="quarter"?"isQTD":"isMTD";

  const hasAnyData=periods.length>0;
  const rowPoolAll=showSecondary?[...GPU_FIN_PRIMARY_ROWS,...GPU_FIN_SECONDARY_ROWS]:GPU_FIN_PRIMARY_ROWS;
  const growthReasons=effMode==="quarter"?(effFHist.quarterly?.qoqReason||{}):(effFHist.monthly?.momReason||{});
  // A comparison across the 2026-07-28 change is no longer refused: the API
  // restates it onto the measure both periods share — the straddling period
  // was captured both ways — and says in words which days each side rests on.
  // The figure is real, so it is printed; the note is what stops it being read
  // as a headline-to-headline move, so it rides with the cell as a marker and
  // a hover. Its legend is the methodology line under the table.
  const growthNotes=effMode==="quarter"?(effFHist.quarterly?.qoqNote||{}):(effFHist.monthly?.momNote||{});
  const yoyNotes=effMode==="quarter"?(effFHist.quarterly?.yoyNote||{}):(effFHist.monthly?.yoyNote||{});

  // Which measure each column is on, and where it changes. Derived from the
  // data on screen, never hard-coded to 2026-07-28, so the next time the
  // source changes shape the matrix explains itself with no code change.
  const basisByPeriod=finBasisByPeriod(series,periods,rowPoolAll);
  const boundaryIdx=finBasisBoundaryIndex(basisByPeriod,periods);
  const hasBasisChange=boundaryIdx>0;
  const basisBoundary=hasBasisChange
    ?{before:periods[boundaryIdx-1],after:periods[boundaryIdx],
      from:basisByPeriod[periods[boundaryIdx-1].period],to:basisByPeriod[periods[boundaryIdx].period]}
    :null;
  // The exact day the source switched, from the API's own timeline.
  const basisChangeDate=(effFHist.priceBasis?.timeline?.changes||[])[0]?.effectiveDate||null;

  // What the price row is actually measuring in the columns on screen.
  const priceBasisNote=(()=>{
    const bases=new Set(Object.values(basisByPeriod).filter(b=>b&&b!=="mixed"));
    if(bases.size===1)return FIN_BASIS_LABEL[[...bases][0]];
    if(bases.size>1)return "the source changed measure mid-history — see the row below each column";
    return effFHist.source?.kind==="getdeploying-weekly"?"period averages of the weekly median $/hr":"period averages of daily $/hr";
  })();

  const pricedPeriodCount=periods.filter(p=>
    rowPoolAll.some(r=>finHasPrice(finPeriodRec(series,r.sku,p.period)))
  ).length;

  return(
    <div style={{marginBottom:14}}>
      {/* Header */}
      <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:8,flexWrap:"wrap"}}>
        <div style={{...S.lbl,color:"#1d4ed8"}}>Financial correlation view</div>
        <div style={{display:"inline-flex",border:"0.5px solid #e5e7eb",borderRadius:6,overflow:"hidden",background:"#fff",opacity:illustrative?0.5:1}}>
          {["quarter","month"].map(v=>{
            const active=effMode===v;
            const disabled=illustrative&&v==="month";
            return(
              <button key={v} onClick={()=>!disabled&&setMode(v)} disabled={disabled}
                title={disabled?"Illustrative data is quarterly-only":undefined}
                style={{fontSize:11,padding:"4px 12px",border:"none",background:active?"#111827":"#fff",color:active?"#fff":"#6b7280",cursor:disabled?"not-allowed":"pointer",fontFamily:"inherit",fontWeight:500,textTransform:"capitalize"}}>
                {v==="quarter"?"Quarter":"Month"}
              </button>
            );
          })}
        </div>
        <span style={{fontSize:10,color:"#9ca3af",flex:1,minWidth:0}}>
          Analyst lens · {effFHist.source?.kind==="getdeploying-weekly"?"period averages of the weekly on-demand median $/hr across providers":"period averages of daily $/hr"} · quarter labels = quarter-end month (Mar/Jun/Sep/Dec){effFHist.priceBasis?.hasChange?" · levels are comparable only within one measure":""}
        </span>

        {/* Export. Disabled while the illustrative preview is on — those
            values are fabricated for layout QA, and a spreadsheet is exactly
            the artefact that would outlive the warning banner once it leaves
            the page. */}
        <button onClick={onExportXlsx} disabled={illustrative||xlsxState==="working"}
          title={illustrative
            ? "Disabled while the illustrative preview is on — those values are not live data."
            : "Download every GPU pricing figure as a formatted Excel workbook: $/hr by model, MoM/QoQ/YoY growth, provider counts, daily raw observations and a data-quality sheet."}
          style={{
            display:"inline-flex",alignItems:"center",gap:6,fontSize:11,fontWeight:600,
            padding:"5px 12px",borderRadius:6,fontFamily:"inherit",whiteSpace:"nowrap",
            border:"0.5px solid "+(xlsxState==="error"?"#fca5a5":"#047857"),
            background:illustrative?"#f3f4f6":(xlsxState==="error"?"#fef2f2":"#047857"),
            color:illustrative?"#9ca3af":(xlsxState==="error"?"#b91c1c":"#fff"),
            cursor:illustrative?"not-allowed":(xlsxState==="working"?"progress":"pointer"),
            opacity:xlsxState==="working"?0.75:1,
          }}>
          {xlsxState==="working"
            ? <><Spin size={10} color="#fff"/> Building…</>
            : xlsxState==="error"
              ? "Export failed — retry"
              : <><svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M8 1v8m0 0L4.8 5.8M8 9l3.2-3.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                    <path d="M2 11v2.5A1.5 1.5 0 0 0 3.5 15h9a1.5 1.5 0 0 0 1.5-1.5V11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
                  </svg> Download Excel</>}
        </button>
      </div>

      {/* Illustrative warning banner */}
      {illustrative&&(
        <div style={{background:"#fef3c7",border:"1px solid #fbbf24",borderRadius:8,padding:"10px 12px",marginBottom:8,fontSize:11,color:"#92400e",lineHeight:1.5}}>
          <div style={{fontWeight:700,marginBottom:2,textTransform:"uppercase",letterSpacing:".04em",fontSize:10}}>⚠ Illustrative — design preview only</div>
          Values below are <b style={{fontWeight:600}}>not sourced from live data</b>. This toggle renders a fixed layout preview of what the full matrix will look like once real quarterly history accumulates. No values are written to KV. No real capture is affected. Flip off to return to the real-only investor view.
        </div>
      )}

      {/* Tracking-since caption (real mode only) */}
      {!illustrative&&since&&(
        <div style={{fontSize:11,color:"#9ca3af",marginBottom:8}}>
          Real tracking since <b style={{color:"#6b7280",fontWeight:600}}>{since}</b>
          {" · "}
          {/* "N periods observed" counted every column, including ones with no
              price at all — it read as N periods of pricing. Count the priced
              ones, and name the shortfall when the two differ. */}
          <b style={{color:"#6b7280",fontWeight:600}}>{pricedPeriodCount}</b> of {periods.length} {effMode==="quarter"?"quarter":"month"}{periods.length===1?"":"s"} carry price data
          {" · "}
          growth rows populate once at least two real periods exist; YoY requires a period from one year prior
        </div>
      )}


      {/* Matrix or empty */}
      {!hasAnyData?(
        <div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"14px 16px"}}>
          <div style={{fontSize:12,color:"#111827",fontWeight:500}}>Matrix populates as real daily snapshots accumulate</div>
          <div style={{fontSize:11,color:"#6b7280",marginTop:3}}>
            This view will show one column per calendar {effMode==="quarter"?"quarter":"month"} and include QoQ/MoM + YoY growth rows once enough real data exists.
          </div>
        </div>
      ):(
        <div style={{border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden",background:"#f9fafb"}}>
          <div style={{overflowX:"auto"}}>
            <table style={{width:"100%",borderCollapse:"collapse",background:"#f3f4f6"}}>
              <thead>
                <tr>
                  <th style={{...finThRow,minWidth:170}}></th>
                  {periods.map((p,ci)=>{
                    // The old badge fired only on isMTD/isQTD, which meant a
                    // 10-day April stub and a fully-captured July rendered
                    // identically. The column now reports what it actually
                    // holds: no capture, captured-but-unpriced, still
                    // running, or thin priced coverage.
                    const rowPool=rowPoolAll;
                    let running=!!p[partialKey];
                    let anyRec=false, anyPriced=false, bestCov=null;
                    for(const row of rowPool){
                      const sr=finPeriodRec(series,row.sku,p.period);
                      if(!sr)continue;
                      anyRec=true;
                      if(sr[partialKey])running=true;
                      if(finHasPrice(sr))anyPriced=true;
                      const c=finPricedCoverage(sr);
                      if(c!=null&&(bestCov==null||c>bestCov))bestCov=c;
                    }
                    let badge=null,badgeColor="#b45309",badgeTitle=null;
                    if(!anyRec){
                      badge="no data";badgeColor="#9ca3af";
                      badgeTitle="No GPU capture recorded for "+p.label+".";
                    }else if(!anyPriced){
                      badge="no price";badgeColor="#b45309";
                      badgeTitle=p.label+" was captured but the feed returned no price, so every price cell is blank.";
                    }else if(running){
                      badge=effMode==="quarter"?"QTD":"MTD";
                      badgeTitle=p.label+" is still in progress — growth and resilience are suppressed for it.";
                    }else if(bestCov!=null&&bestCov<FIN_LOW_COVERAGE){
                      badge=Math.round(bestCov*100)+"%";
                      badgeTitle="Only "+Math.round(bestCov*100)+"% of the days in "+p.label+" carry a price — averages and growth off this period are indicative.";
                    }
                    return(
                      <th key={p.period}
                          style={{...finTh,color:anyRec?finTh.color:"#c7cbd1",...finBoundaryStyle(ci===boundaryIdx)}}
                          title={badgeTitle||undefined}>
                        {p.label}
                        {badge&&<span style={{marginLeft:3,fontSize:8,color:badgeColor,fontWeight:600}}>{badge}</span>}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {/* Section A: Pricing per Hour */}
                <tr><td colSpan={periods.length+1} style={finSectionTh}>
                  Pricing per Hour
                  <span style={{fontWeight:500,textDecoration:"none",color:"#6b7280",fontSize:10,marginLeft:6}}>
                    {priceBasisNote} &middot; hover a cell for the detail
                  </span>
                </td></tr>
                {renderFinPriceRows(GPU_FIN_PRIMARY_ROWS,series,periods,partialKey,false,boundaryIdx)}
                {!illustrative&&showSecondary&&renderFinPriceRows(GPU_FIN_SECONDARY_ROWS,series,periods,partialKey,true,boundaryIdx)}
                {/* Only when more than one measure is on screen — otherwise
                    it is a row of identical words. */}
                {!illustrative&&hasBasisChange&&renderFinBasisRow(basisByPeriod,periods,boundaryIdx)}

                {/* Spacer */}
                <tr><td colSpan={periods.length+1} style={{height:8}}></td></tr>

                {/* Section B: QoQ/MoM Growth */}
                <tr><td colSpan={periods.length+1} style={finSectionTh}>{growthLabel}</td></tr>
                {renderFinGrowthRows(GPU_FIN_PRIMARY_ROWS,growth,periods,false,series,partialKey,boundaryIdx,growthReasons,growthNotes)}
                {!illustrative&&showSecondary&&renderFinGrowthRows(GPU_FIN_SECONDARY_ROWS,growth,periods,true,series,partialKey,boundaryIdx,growthReasons,growthNotes)}

                {/* Spacer */}
                <tr><td colSpan={periods.length+1} style={{height:8}}></td></tr>

                {/* Section C: YoY Growth */}
                <tr><td colSpan={periods.length+1} style={finSectionTh}>YoY Growth</td></tr>
                {renderFinGrowthRows(GPU_FIN_PRIMARY_ROWS,yoy,periods,false,series,partialKey,boundaryIdx,null,yoyNotes,true)}
                {!illustrative&&showSecondary&&renderFinGrowthRows(GPU_FIN_SECONDARY_ROWS,yoy,periods,true,series,partialKey,boundaryIdx,null,yoyNotes,true)}

                {/* Spacer */}
                <tr><td colSpan={periods.length+1} style={{height:8}}></td></tr>

                {/* Section D: Provider Count — vendor breadth observed per (SKU, period).
                   Not rendered in illustrative mode (placeholder values don't carry it). */}
                {!illustrative&&<>
                  <tr><td colSpan={periods.length+1} style={finSectionTh}>Provider Count</td></tr>
                  {renderFinProviderRows(GPU_FIN_PRIMARY_ROWS,series,periods,false,boundaryIdx)}
                  {showSecondary&&renderFinProviderRows(GPU_FIN_SECONDARY_ROWS,series,periods,true,boundaryIdx)}

                  {/* Spacer */}
                  <tr><td colSpan={periods.length+1} style={{height:8}}></td></tr>

                  {/* Section E: Price Resilience Signal — flags where price has
                     held flat or risen across 2 consecutive completed periods.
                     Customer's "for prices not to go down is a big deal" lens —
                     stable older-gen prices imply tight supply / strong ROI. */}
                  <tr><td colSpan={periods.length+1} style={finSectionTh}>Price Resilience Signal</td></tr>
                  {renderFinResilienceRows(GPU_FIN_PRIMARY_ROWS,growth,periods,series,partialKey,false,boundaryIdx)}
                  {showSecondary&&renderFinResilienceRows(GPU_FIN_SECONDARY_ROWS,growth,periods,series,partialKey,true,boundaryIdx)}
                </>}
              </tbody>
            </table>
          </div>

          {/* Show more / Collapse secondary rows — hidden in illustrative mode (no secondary data) */}
          {!illustrative&&(
            <div style={{padding:"6px 10px",borderTop:"0.5px solid #e5e7eb",background:"#fafafa",display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:6}}>
              <span style={{fontSize:10,color:"#9ca3af"}}>
                {showSecondary?"Primary + secondary GPUs":"Primary GPUs (A100 / H100 / H200 / B200 / GB200)"} · tracked basket is fixed at the strategic accelerators captured by the upstream; the full 90+ SKU vendor table lives in Infra Monitoring.
              </span>
              <button onClick={()=>setShowSecondary(s=>!s)}
                style={{fontSize:10,padding:"4px 10px",border:"0.5px solid #d1d5db",borderRadius:4,background:"#fff",color:"#374151",cursor:"pointer",fontFamily:"inherit",fontWeight:500}}>
                {showSecondary?"− Hide secondary (L40S)":"+ Show L40S"}
              </button>
            </div>
          )}
          {illustrative&&(
            <div style={{padding:"6px 10px",borderTop:"0.5px solid #e5e7eb",background:"#fffbeb",fontSize:10,color:"#92400e",fontWeight:500}}>
              ⚠ Illustrative mode is on — values are NOT live. Flip off in diagnostics to return to the real-only investor view.
            </div>
          )}
        </div>
      )}

      {/* Methodology footnote — concise, customer-spec wording. */}
      <div style={{fontSize:10,color:"#9ca3af",lineHeight:1.5,marginTop:6}}>
        <b style={{color:"#6b7280",fontWeight:600}}>Methodology:</b> GPU prices are real daily observations averaged by SKU and calendar period — no estimates, no backfill. {hasBasisChange?<><b style={{color:"#6b7280",fontWeight:600}}>What the source publishes changed mid-history</b>, so a period carries one of two measures: through {basisChangeDate?dayBefore(basisChangeDate):"the earlier periods"} a per-vendor min–max range, of which the <b style={{color:"#6b7280",fontWeight:600}}>floor</b> (the single cheapest listing among ~50 providers) is shown; from {basisChangeDate||"the later periods"} a single <b style={{color:"#6b7280",fontWeight:600}}>median</b> across providers. The two are different statistics and their levels are not comparable — the floor is volatile and one outlier listing moves it, which is why it sits far below the median. A period that straddles the change takes the measure covering most of its days and averages only those days; its tooltip names the other measure and what it averaged.</>:<>Every period in this table is measured the same way — <b style={{color:"#6b7280",fontWeight:600}}>{priceBasisNote}</b> — so the levels are comparable end to end.</>} Growth is computed only between completed periods; a period still in progress (QTD/MTD) is suppressed. A comparison spanning the change is restated onto the measure both periods share — the straddling period was captured both ways, so a like-for-like figure exists — and marked <sup style={{color:"#b45309",fontWeight:700}}>&Dagger;</sup>, with the days each side rests on in its tooltip; that is a real change, not a headline-to-headline one. Only where nothing converts between the two measures does a cell read <span style={{color:"#b45309",fontWeight:600}}>measure changed</span> rather than a fabricated percentage. A <sup style={{color:"#b45309",fontWeight:700}}>&deg;</sup> marks a value resting on a period where under {Math.round(FIN_LOW_COVERAGE*100)}% of days carry a price. The column axis is continuous, so a period with no capture stays visible as an empty column. GPU prices are not summed, because there is no meaningful total price across SKUs. Provider count shows observed vendor breadth where available. Stable or rising prices in older GPUs can indicate tight supply or strong ROI.
      </div>
    </div>
  );
}

function IllustrativeToggle({illustrative,setIllustrative}){
  return(
    <label style={{display:"inline-flex",alignItems:"center",gap:6,fontSize:10,color:illustrative?"#92400e":"#6b7280",cursor:"pointer",padding:"3px 8px",borderRadius:12,background:illustrative?"#fef3c7":"#fff",border:"0.5px solid "+(illustrative?"#fbbf24":"#e5e7eb"),fontWeight:500,whiteSpace:"nowrap"}}>
      <span style={{position:"relative",width:24,height:14,background:illustrative?"#f59e0b":"#d1d5db",borderRadius:7,transition:"background 0.15s",flexShrink:0}}>
        <span style={{position:"absolute",top:1,left:illustrative?11:1,width:12,height:12,background:"#fff",borderRadius:"50%",transition:"left 0.15s",boxShadow:"0 1px 2px rgba(0,0,0,0.15)"}}/>
      </span>
      <input type="checkbox" checked={illustrative} onChange={e=>setIllustrative(e.target.checked)} style={{display:"none"}}/>
      <span>Illustrative (design preview)</span>
    </label>
  );
}

// Price cells carry whichever measure the source published for that period —
// the FLOOR of a vendor range through 2026-07-27, the vendor MEDIAN after —
// so every tooltip names its measure first. Without that an H100 reading
// "$0.54" looks like a market rate rather than one outlier listing sitting
// under a $14.90 ceiling, and the step to "$3.34" looks like a price move
// rather than a change of units. A period that straddles the change also
// reports the other measure over its own days, which is the number that
// actually shows the market was flat through the transition.
// Periods built on thin priced coverage get a visible marker.
function renderFinPriceRows(rows,series,periods,partialKey,dim,boundaryIdx){
  return rows.map(row=>{
    const byPeriod=Object.fromEntries((series[row.sku]||[]).map(x=>[x.period,x]));
    return(
      <tr key={"price-"+row.sku}>
        <td style={{...finTdRow,color:dim?"#6b7280":"#111827"}}>{row.shortLabel}</td>
        {periods.map((p,i)=>{
          const s=byPeriod[p.period];
          const val=finPrice(s);
          const basis=finBasis(s);
          const cov=finPricedCoverage(s);
          const thin=val!=null&&cov!=null&&cov<FIN_LOW_COVERAGE;
          const parts=[];
          if(s){
            parts.push((basis==="median"?"Median ":basis==="floor"?"Floor (min) ":"")+fmtMoney(val));
            if(s.avgPriceMidpoint!=null)parts.push("range midpoint "+fmtMoney(s.avgPriceMidpoint));
            if(s.avgMaxPricePerHour!=null)parts.push("ceiling (max) "+fmtMoney(s.avgMaxPricePerHour));
            if(s.avgSpreadMultiple!=null)parts.push("spread "+s.avgSpreadMultiple.toFixed(1)+"x");
            const dp=s.daysWithPriceInMonth!=null?s.daysWithPriceInMonth:s.daysWithPriceInQuarter;
            const dc=s.daysCoveredInMonth!=null?s.daysCoveredInMonth:s.daysCoveredInQuarter;
            const dn=s.monthDayCount!=null?s.monthDayCount:s.quarterDayCount;
            if(dp!=null&&dn!=null)parts.push(dp+" of "+dn+" days priced on this basis"+(dc!=null&&dc!==dp?" ("+dc+" captured)":""));
            // The straddle period: say plainly that some captured days are
            // excluded from the average, and what they averaged to. Silently
            // dropping them is how a 4-day median ends up labelled a month.
            if(s.mixedBasis&&s.alternateBasis&&s.alternatePricePerHour!=null){
              const altDays=s.basisDayCounts?s.basisDayCounts[s.alternateBasis]:null;
              parts.push("the source changed measure inside this period — its "
                +(altDays!=null?altDays+" ":"")+FIN_BASIS_SHORT[s.alternateBasis]
                +" day"+(altDays===1?"":"s")+" averaged "+fmtMoney(s.alternatePricePerHour)
                +" and are excluded from the figure above");
            }
            if(s.basisRemapped)parts.push("price recovered from the feed's max field");
          }else{
            parts.push("No capture for "+p.label);
          }
          return(
            <td key={p.period}
                style={{...finTd,color:dim?"#6b7280":(val==null?"#d1d5db":finTd.color),...finBoundaryStyle(i===boundaryIdx)}}
                title={parts.join(" · ")}>
              {fmtMoney(val)}
              {thin&&<sup style={{color:"#b45309",fontSize:8,fontWeight:700,marginLeft:1}}>&deg;</sup>}
            </td>
          );
        })}
      </tr>
    );
  });
}

/* The basis row. Sits directly under the price rows and states, per column,
   what the number above it measures. This is the row that makes the step
   self-explanatory: a reader scanning left to right sees "floor · floor ·
   floor · floor | median · median" and the dashed rule where it changed,
   instead of an unexplained five-fold jump. Rendered only when more than one
   basis is on screen — when everything is one measure it would be noise. */
function renderFinBasisRow(basisByPeriod,periods,boundaryIdx){
  return(
    <tr key="basis-row">
      <td style={{...finTdRow,color:"#6b7280",fontWeight:600,fontSize:10}}>Measure published</td>
      {periods.map((p,i)=>{
        const b=basisByPeriod[p.period];
        const label=b==="mixed"?"mixed":b?FIN_BASIS_SHORT[b]:"—";
        const known=!!b&&b!=="mixed";
        return(
          <td key={p.period} style={{...finTdDim,fontSize:9,...finBoundaryStyle(i===boundaryIdx)}}
              title={known
                ?p.label+" is measured as the "+FIN_BASIS_LABEL[b]+"."
                :b==="mixed"
                  ?p.label+" contains days measured both ways; each SKU uses whichever measure covers most of its days."
                  :"No price captured for "+p.label+"."}>
            <span style={{color:known?(b==="median"?"#1d4ed8":"#6b7280"):"#d1d5db",fontWeight:600,letterSpacing:".02em"}}>{label}</span>
          </td>
        );
      })}
    </tr>
  );
}

// Growth rows honour the methodology note literally: a period that is still
// running (MTD/QTD) is suppressed rather than compared against a completed
// prior — a half-finished period average is not a period. Comparisons that
// lean on a thinly-priced period on either side still render, but carry a
// marker so nobody reads "+128.7%" as a clean month-over-month move when one
// side of it is a 10-day stub.
function renderFinGrowthRows(rows,growth,periods,dim,series,partialKey,boundaryIdx,reasons,notes,isYoY){
  const priorIdOf=isYoY?finYearPriorPeriodId:finPriorPeriodId;
  const priorNoun=isYoY?"the same period last year":"the prior period";
  return rows.map(row=>{
    const row_g=growth[row.sku]||{};
    const row_r=(reasons&&reasons[row.sku])||{};
    const row_n=(notes&&notes[row.sku])||{};
    return(
      <tr key={"g-"+row.sku}>
        <td style={{...finTdRow,color:dim?"#6b7280":"#111827"}}>{row.shortLabel}</td>
        {periods.map((p,i)=>{
          const bStyle=finBoundaryStyle(i===boundaryIdx);
          const cur=series?finPeriodRec(series,row.sku,p.period):null;
          if(partialKey&&(p[partialKey]||finIsPartial(cur,partialKey))){
            return(
              <td key={p.period} style={{...finTdDim,...bStyle}}
                  title={"Suppressed — "+p.label+" is still in progress; a part-period average is not comparable to a completed prior period."}>
                <span style={{color:"#d1d5db"}}>&mdash;</span>
              </td>
            );
          }
          const v=row_g[p.period];
          const priorId=priorIdOf(p.period);
          const prior=series&&priorId?finPeriodRec(series,row.sku,priorId):null;
          const curCov=finPricedCoverage(cur), priorCov=finPricedCoverage(prior);
          const thin=v!=null&&((curCov!=null&&curCov<FIN_LOW_COVERAGE)||(priorCov!=null&&priorCov<FIN_LOW_COVERAGE));
          // A blank growth cell and a refused growth cell look the same. The
          // API now says which it is, and the difference matters enormously:
          // "we have no data" versus "these two numbers measure different
          // things and comparing them would invent a price move".
          // Only the first is true here when the comparator is simply absent —
          // an empty cell must not be blamed on a measure change that sits
          // somewhere else entirely.
          const refusal=v==null?row_r[p.period]:null;
          const curBasis=finBasis(cur), priorBasis=finBasis(prior);
          const basisBreak=v==null&&curBasis&&priorBasis&&curBasis!==priorBasis;
          // Set only where the two periods are headlined on different measures
          // and the API restated the change onto the one they share, through a
          // straddle period captured both ways. The figure is like-for-like,
          // but it is not a headline-to-headline move, and the note names the
          // days each side rests on. Marked ‡, whose legend is the methodology
          // line under this table.
          const restated=v!=null?row_n[p.period]:null;
          const title=v!=null?(
            "vs "+(priorId||priorNoun)+
            (restated?" · "+restated:(curBasis?" · both on the "+FIN_BASIS_SHORT[curBasis]+" basis":""))+
            (curCov!=null?" · this period "+Math.round(curCov*100)+"% priced":"")+
            (priorCov!=null?" · "+(isYoY?"year-ago":"prior")+" period "+Math.round(priorCov*100)+"% priced":"")+
            (thin?" · thin coverage on one side — treat as indicative":"")
          ):(refusal
            ||(priorId&&!prior?"No capture for "+priorId+", so there is nothing to compare "+p.label+" against.":undefined));
          return(
            <td key={p.period} style={{...finTdDim,...bStyle}} title={title}>
              {basisBreak
                // Named rather than left as an em-dash: this is the cell the
                // customer's eye lands on when asking "why did it jump?". Only
                // reached now where nothing converts between the two measures.
                ? measureChangedTag()
                : <>{fmtGrowth(v)}{restated&&<sup style={{color:"#b45309",fontSize:8,fontWeight:700,marginLeft:1}}>&Dagger;</sup>}{thin&&<sup style={{color:"#b45309",fontSize:8,fontWeight:700,marginLeft:1}}>&deg;</sup>}</>}
            </td>
          );
        })}
      </tr>
    );
  });
}

// Provider count per (SKU, period) — integer count of distinct providers
// observed in the period. Comes from the API's avgProviderCount field
// (mean of daily provider counts within the period; rounded for display).
// Customer's "Where are the providers?" lens: lets the operator see vendor
// breadth without cluttering the price cells.
function renderFinProviderRows(rows,series,periods,dim,boundaryIdx){
  const fmtProv=v=>{
    if(v==null||!isFinite(v)||v<=0)return<span style={{color:"#d1d5db"}}>—</span>;
    const n=Math.round(v);
    return <span style={{color:"#374151"}}>{n}</span>;
  };
  return rows.map(row=>{
    const byPeriod=Object.fromEntries((series[row.sku]||[]).map(x=>[x.period,x]));
    return(
      <tr key={"prov-"+row.sku}>
        <td style={{...finTdRow,color:dim?"#6b7280":"#111827"}}>{row.shortLabel}</td>
        {periods.map((p,i)=>{
          const s=byPeriod[p.period];
          return(
            <td key={p.period} style={{...finTdDim,...finBoundaryStyle(i===boundaryIdx)}}
                title={s?Math.round(s.avgProviderCount||0)+" distinct providers observed (avg of daily counts in "+p.label+")":undefined}>
              {fmtProv(s?s.avgProviderCount:null)}
            </td>
          );
        })}
      </tr>
    );
  });
}

// Per-(SKU, period) price resilience signal. The rule — which periods are
// graded, and Stable/up · Mixed · Falling over a 2M/2Q look-back — is
// resilienceSignal() in js/gpu-resilience.js, the same call the Excel export
// makes, so the download cannot grade a period differently from this table.
// Stable/up is green (the investor-side "for prices NOT to go down is a big
// deal" read); Mixed and Falling are grey, since neither is a resilience
// signal.
//
// What stays here is resolving the three periods the rule reads and saying
// why a cell is blank. P-1 and P-2 are resolved by calendar id, never by array
// position: the column axis is continuous, so a stalled feed puts an empty
// column in the middle of it, and stepping back one slot would compare across
// the hole.
function renderFinResilienceRows(rows,growth,periods,series,partialKey,dim,boundaryIdx){
  const blank=(key,title,bStyle)=>(
    <td key={key} style={{...finTdDim,...bStyle}} title={title}><span style={{color:"#d1d5db"}}>&mdash;</span></td>
  );
  return rows.map(row=>{
    const row_g=growth[row.sku]||{};
    return(
      <tr key={"res-"+row.sku}>
        <td style={{...finTdRow,color:dim?"#6b7280":"#111827"}}>{row.shortLabel}</td>
        {periods.map((p,idx)=>{
          const bStyle=finBoundaryStyle(idx===boundaryIdx);
          const cur=finPeriodRec(series,row.sku,p.period);
          const priorId=finPriorPeriodId(p.period);
          const prior=priorId?finPeriodRec(series,row.sku,priorId):null;
          const prior2Id=priorId?finPriorPeriodId(priorId):null;
          const prior2=prior2Id?finPeriodRec(series,row.sku,prior2Id):null;
          const cqp=row_g[p.period];
          const pqp=priorId?row_g[priorId]:null;
          const curCov=finPricedCoverage(cur), priorCov=finPricedCoverage(prior);
          const sig=resilienceSignal({
            captured:!!cur,
            priced:finHasPrice(cur),
            inProgress:!!(p[partialKey]||finIsPartial(cur,partialKey)),
            bases:[cur,prior,prior2].map(finBasis),
            growth:cqp,priorGrowth:pqp,
            coverage:curCov,priorCoverage:priorCov,
            quarterly:partialKey==="isQTD",
          });

          if(sig.state==="no-capture")return blank(p.period,"No capture recorded for "+p.label+".",bStyle);
          // Provider counts alone cannot produce a resilience read.
          if(sig.state==="no-price")return blank(p.period,p.label+" was captured but carries no price data, so no resilience signal can be computed.",bStyle);
          if(sig.state==="in-progress")return blank(p.period,p.label+" is still in progress.",bStyle);
          if(sig.state==="measure-changed")
            return blank(p.period,"Spans a change in what the source publishes ("+sig.bases.map(b=>FIN_BASIS_SHORT[b]).join(" vs ")+"), so a two-period trend cannot be read across it.",bStyle);
          if(sig.state==="no-lookback")
            return blank(p.period,"Needs two consecutive completed periods of growth; not available at "+p.label+".",bStyle);

          const stable=sig.state==="stable";
          const bg=stable?"#ecfdf5":"#f3f4f6";
          const fg=stable?"#047857":"#6b7280";
          const title=p.label+" growth "+cqp.toFixed(1)+"% · prior period growth "+pqp.toFixed(1)+"%"
            +(curCov!=null?" · "+Math.round(curCov*100)+"% priced":"")
            +(sig.thin?" · thin coverage on one side — indicative only":"");
          return(
            <td key={p.period} style={{...finTdDim,...bStyle}}>
              <span style={{fontSize:9,fontWeight:600,padding:"1px 6px",borderRadius:3,background:bg,color:fg,whiteSpace:"nowrap"}} title={title}>
                {sig.label}{sig.thin&&<sup style={{color:"#b45309",fontSize:8,fontWeight:700,marginLeft:1}}>&deg;</sup>}
              </span>
            </td>
          );
        })}
      </tr>
    );
  });
}

/* ─── GPU History Shell ─────────────────────────────────────
   Segmented Quarter | Daily toggle; Quarter is the investor-facing
   default. Quarter view uses /api/gpu-hardware-pricing-history?view=quarter
   (real-only by default — backfill/synthetic seeds are excluded). Daily
   view remains available as a secondary drill-down. */
function GPUHistoryShell({histView,setHistView,qHist,qHistErr,hist,histErr}){
  return(
    <div style={{marginBottom:14}}>
      <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:8,flexWrap:"wrap"}}>
        <div style={{...S.lbl,color:"#0e7490"}}>GPU Pricing History</div>
        <div style={{display:"inline-flex",border:"0.5px solid #e5e7eb",borderRadius:6,overflow:"hidden",background:"#fff"}}>
          {["quarter","daily"].map(v=>{
            const active=histView===v;
            return(
              <button key={v} onClick={()=>setHistView(v)}
                style={{fontSize:11,padding:"4px 12px",border:"none",background:active?"#111827":"#fff",color:active?"#fff":"#6b7280",cursor:"pointer",fontFamily:"inherit",fontWeight:500,textTransform:"capitalize"}}>
                {v==="quarter"?"Quarter (QoQ)":"Daily"}
              </button>
            );
          })}
        </div>
        <span style={{fontSize:10,color:"#9ca3af"}}>
          Investor lens · {qHist?.source?.kind==="getdeploying-weekly"?"weekly on-demand medians":"daily snapshots"} aggregated by calendar quarter (Q1 Jan–Mar, Q2 Apr–Jun, Q3 Jul–Sep, Q4 Oct–Dec UTC)
        </span>
      </div>
      {histView==="quarter"
        ? <GPUQuarterlyBlock qHist={qHist} qHistErr={qHistErr}/>
        : <GPUHistoryBlock hist={hist} histErr={histErr} hideHeader/>
      }
    </div>
  );
}

/* ─── Quarterly GPU Pricing History ─────────────────────────
   QoQ signal cards · quarter comparison table · quarter matrix
   Values default to quarter-CLOSE (the last real snapshot inside the
   quarter). Quarter-average is computed and surfaced separately — it
   never silently replaces close-to-close. Low-coverage quarters (any
   quarter with <25% daily coverage) are flagged in the UI. */
const GPU_QUARTER_QOQ_SKUS=["Nvidia H100","Nvidia H200","Nvidia B200","Nvidia A100"];

function fmtPct(v,digits=1){
  if(v==null||!isFinite(v))return"—";
  return (v>0?"+":"")+v.toFixed(digits)+"%";
}
function fmtNum(v,digits=2){
  if(v==null||!isFinite(v))return"—";
  return (v>0?"+":"")+v.toFixed(digits);
}
function fmtInt(v){
  if(v==null||!isFinite(v))return"—";
  return (v>0?"+":"")+Math.round(v);
}

/* State machine for the quarter section.
   - service_unavailable       → qHistErr
   - loading                   → no response yet
   - empty_no_tracking         → no real snapshots at all
   - insufficient_history_bootstrap  → ≥1 real snapshot but no SKU has qoq.status==="ok"
   - qoq_available             → at least one SKU has a real prior completed quarter
*/
function computeSectionMode(qHist,qHistErr){
  if(qHistErr)return"service_unavailable";
  if(!qHist)return"loading";
  if(!qHist.trackingSinceRealDate)return"empty_no_tracking";
  const qoq=qHist.qoq||{};
  const anyQoQ=Object.values(qoq).some(c=>c&&c.status==="ok");
  return anyQoQ?"qoq_available":"insufficient_history_bootstrap";
}

function nextQuarterId(qid){
  // "2026-Q2" → "2026-Q3"; "2026-Q4" → "2027-Q1"
  const m=/^(\d{4})-Q([1-4])$/.exec(qid||"");
  if(!m)return null;
  const year=parseInt(m[1],10);
  const q=parseInt(m[2],10);
  if(q<4)return year+"-Q"+(q+1);
  return (year+1)+"-Q1";
}

function qtdStatusLabel(q){
  if(!q)return"no data";
  const d=q.daysCoveredInQuarter||0;
  const cov=q.coverageRatioWithinQuarter||0;
  if(d<3)return"early tracking";
  if(cov<0.25)return"low coverage";
  if(cov<0.60)return"building history";
  return"monitoring-grade (not yet QoQ)";
}

function GPUQuarterlyBlock({qHist,qHistErr}){
  const mode=computeSectionMode(qHist,qHistErr);

  if(mode==="service_unavailable"){
    return(
      <div style={{background:"#f9fafb",border:"1px dashed #d1d5db",borderRadius:8,padding:"14px 16px"}}>
        <div style={{fontSize:11,color:"#6b7280"}}>Quarter service temporarily unavailable — live embed below still loads.</div>
      </div>
    );
  }
  if(mode==="loading"){
    return <Shimmer rows={3}/>;
  }
  if(mode==="empty_no_tracking"){
    return(
      <div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:10,padding:"14px 16px"}}>
        <div style={{fontSize:12,color:"#111827",fontWeight:500}}>Tracking starts with the next daily capture</div>
        <div style={{fontSize:11,color:"#6b7280",marginTop:3}}>
          Real production snapshots will accumulate here. QTD metrics and QoQ comparisons appear automatically once real data is captured.
        </div>
      </div>
    );
  }

  const since=qHist.trackingSinceRealDate;
  const latest=qHist.latestRealSnapshotDate;
  const quarters=qHist.quartersAvailable||[];
  const series=qHist.series||{};
  const qoq=qHist.qoq||{};
  const signals=qHist.signals||{};
  const trackedSKUs=qHist.trackedSKUs||[];

  // Current quarter per SKU = last element in that SKU's quarter series (real-only).
  const currentQuarterBySku={};
  for(const sku of trackedSKUs){
    const qs=series[sku]||[];
    currentQuarterBySku[sku]=qs[qs.length-1]||null;
  }
  // Section-wide "current quarter" label — derived from whichever SKU has data.
  const anyCurrent=Object.values(currentQuarterBySku).find(q=>q);
  const currentQuarterId=anyCurrent?.quarter||null;
  const firstQoQQuarter=currentQuarterId?nextQuarterId(currentQuarterId):null;
  const currentIsQTD=anyCurrent?.isQTD===true;

  const bootstrap=mode==="insufficient_history_bootstrap";

  // The matrix heading names the measure only when every quarter on screen is
  // on one. The source switched from a range floor to a vendor median on
  // 2026-07-28, so Q2 closes on the floor and Q3 on the median: a heading that
  // says "min" (or "median") is wrong for half the cells, and each cell
  // already names its own.
  const matrixBases=new Set();
  for(const sku of trackedSKUs)for(const q of (series[sku]||[]))if(q.priceBasis)matrixBases.add(q.priceBasis);
  const matrixBasis=matrixBases.size===1?[...matrixBases][0]:null;

  return(
    <div>
      {/* Header line — always rendered */}
      <div style={{fontSize:11,color:"#9ca3af",marginBottom:8}}>
        Tracking since <b style={{color:"#6b7280",fontWeight:600}}>{since}</b>
        {latest&&latest!==since&&<> · latest <b style={{color:"#6b7280",fontWeight:600}}>{latest}</b></>}
        {" · "}{quarters.length} quarter{quarters.length===1?"":"s"} observed
        {" · "}<span style={{color:"#6b7280"}}>
          {bootstrap?"QTD build-up · QoQ unlocks at "+(firstQoQQuarter||"next quarter"):"QoQ = quarter-close vs prior-quarter close"}
        </span>
      </div>

      {/* Bootstrap banner + building-history strip (bootstrap mode only) */}
      {bootstrap&&(
        <BootstrapExplainer since={since} currentQuarterId={currentQuarterId} currentQuarter={anyCurrent} firstQoQQuarter={firstQoQQuarter} trackedSKUs={trackedSKUs} currentQuarterBySku={currentQuarterBySku}/>
      )}

      {/* Cards row — QoQ cards in qoq mode, QTD NOW cards in bootstrap mode. */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(220px,1fr))",gap:8,marginBottom:10}}>
        {GPU_QUARTER_QOQ_SKUS.map(sku=>{
          const c=qoq[sku];
          const cur=currentQuarterBySku[sku];
          const short=sku.replace(/^Nvidia\s+/i,"");
          // Per-SKU mode selector: QoQ if this SKU specifically has ok status; QTD if we have current-quarter data; empty otherwise.
          if(c&&c.status==="ok"){
            return <QoQCard key={sku} short={short} c={c} sig={signals[sku]}/>;
          }
          if(cur){
            return <QTDNowCard key={sku} short={short} since={since} cur={cur} firstQoQQuarter={firstQoQQuarter}/>;
          }
          return(
            <div key={sku} style={{background:"#fafafa",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"10px 12px"}}>
              <div style={{...S.lbl,color:"#6b7280",fontSize:9}}>{short} · no current data</div>
              <div style={{fontSize:11,color:"#9ca3af",marginTop:4}}>no real snapshot yet</div>
            </div>
          );
        })}
      </div>

      {/* Primary table — switches on section mode */}
      {bootstrap
        ? <CurrentQuarterSnapshotTable trackedSKUs={trackedSKUs} currentQuarterBySku={currentQuarterBySku} firstQoQQuarter={firstQoQQuarter}/>
        : <QoQComparisonTable trackedSKUs={trackedSKUs} qoq={qoq} series={series} signals={signals} currentQuarterBySku={currentQuarterBySku}/>
      }

      {/* Quarter matrix — close $/hr by SKU × quarter, each on its own measure */}
      {quarters.length>=1&&(
        <div style={{border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden",background:"#fff",marginBottom:10}}>
          <div style={{padding:"9px 14px",borderBottom:"0.5px solid #f3f4f6",display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,flexWrap:"wrap"}}>
            <span style={{fontSize:11,fontWeight:600,color:"#111827"}}
                  title={matrixBasis?"Measured as the "+FIN_BASIS_LABEL[matrixBasis]:undefined}>
              Quarter-close {matrixBasis?FIN_BASIS_SHORT[matrixBasis]+" ":""}$/hr · SKU × quarter matrix
            </span>
            <span style={{fontSize:10,color:"#9ca3af"}}>
              {matrixBasis?"":"measure differs by quarter and is named in each cell · "}quarter average underneath · QTD quarters marked
            </span>
          </div>
          <div style={{overflowX:"auto"}}>
            <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
              <thead>
                <tr style={{background:"#fafafa"}}>
                  <th style={gpuTh}>GPU</th>
                  {quarters.map(q=>(
                    <th key={q} style={{...gpuTh,textAlign:"right"}}>{q}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {trackedSKUs.map(sku=>{
                  const quarterHistory=series[sku]||[];
                  const byQuarter={};
                  for(const q of quarterHistory)byQuarter[q.quarter]=q;
                  return(
                    <tr key={sku} style={{borderTop:"0.5px solid #f3f4f6"}}>
                      <td style={gpuTd}><span style={{fontWeight:600,color:"#111827"}}>{sku}</span></td>
                      {quarters.map(qid=>{
                        const q=byQuarter[qid];
                        if(!q)return <td key={qid} style={{...gpuTd,textAlign:"right",color:"#d1d5db"}}>—</td>;
                        // Basis-aware fields with a fallback to the legacy
                        // floor-only ones. The source stopped publishing a
                        // floor on 2026-07-28, so reading the Min fields
                        // alone renders every quarter after that as a dash
                        // even though prices kept arriving.
                        const close=q.quarterClosePricePerHour!=null?q.quarterClosePricePerHour:q.quarterCloseMinPricePerHour;
                        const avg=q.quarterAveragePricePerHour!=null?q.quarterAveragePricePerHour:q.quarterAverageMinPricePerHour;
                        const basis=q.priceBasis;
                        return(
                          <td key={qid} style={{...gpuTd,textAlign:"right"}}
                              title={basis?"Measured as the "+FIN_BASIS_LABEL[basis]+(q.mixedBasis?" — this quarter also holds days on the other measure, which are excluded":""):undefined}>
                            <div style={{fontWeight:600,color:"#059669"}}>{close!=null?"$"+close.toFixed(2):"—"}{q.isQTD&&<span style={{fontSize:9,color:"#9ca3af",fontWeight:500,marginLeft:3}}>QTD</span>}</div>
                            {avg!=null&&<div style={{fontSize:10,color:"#9ca3af",marginTop:1}}>avg ${avg.toFixed(2)}</div>}
                            {basis&&<div style={{fontSize:9,color:basis==="median"?"#1d4ed8":"#9ca3af",marginTop:1}}>{FIN_BASIS_SHORT[basis]}</div>}
                            {q.lowCoverage&&<div style={{fontSize:9,color:"#9ca3af",marginTop:1}} title="Fewer captured days than the full quarter.">partial coverage</div>}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Methodology note */}
      <div style={{fontSize:10,color:"#9ca3af",lineHeight:1.5,marginBottom:4}}>
        <b style={{color:"#6b7280",fontWeight:600}}>Methodology:</b> {qHist?.source?.kind==="getdeploying-weekly"
          ?"Prices are GetDeploying's weekly on-demand median $/hr across providers (CC BY 4.0), one measure throughout. QoQ uses quarter-close values (the latest week in the quarter). Quarter averages are the mean over the quarter's days, each week counting for the days it covers, and are surfaced separately — they do not replace close-to-close. Coverage = days with a published week / calendar days in the quarter (QTD quarters use elapsed days only)."
          :"QoQ uses quarter-close values (last real snapshot in the quarter). Quarter averages are computed across all real snapshots in the quarter and surfaced separately — they do not replace close-to-close. Coverage = distinct real snapshot days / calendar days in the quarter (QTD quarters use elapsed days only). Synthetic/backfill-only validation points are excluded."}
      </div>
    </div>
  );
}

function BootstrapExplainer({since,currentQuarterId,currentQuarter,firstQoQQuarter,trackedSKUs,currentQuarterBySku}){
  // Aggregate strip: use the best-covered current-quarter entry to describe progress.
  const qs=trackedSKUs.map(s=>currentQuarterBySku[s]).filter(Boolean);
  const bestCovered=qs.reduce((a,b)=>{
    if(!a)return b;
    if(!b)return a;
    return (b.coverageRatioWithinQuarter||0)>(a.coverageRatioWithinQuarter||0)?b:a;
  },null);
  const daysCovered=bestCovered?bestCovered.daysCoveredInQuarter:0;
  const denom=bestCovered?bestCovered.quarterDayCount:null;
  const coveragePct=bestCovered&&denom?Math.round((daysCovered/denom)*100):0;
  return(
    <>
      <div style={{background:"#ecfeff",border:"0.5px solid #a5f3fc",borderRadius:8,padding:"10px 12px",marginBottom:10,fontSize:11,color:"#155e75",lineHeight:1.5}}>
        <b style={{fontWeight:600}}>Quarter view is live.</b> Real tracking began on <b style={{fontWeight:600}}>{since}</b>, so this section currently shows <b style={{fontWeight:600}}>QTD build-up metrics</b> — real snapshots of close price, provider count, and spread for the in-progress quarter. True QoQ comparisons appear automatically once the first prior quarter completes{firstQoQQuarter?(<> (first QoQ quarter: <b style={{fontWeight:600}}>{firstQoQQuarter}</b>)</>):null}.
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(140px,1fr))",gap:8,marginBottom:10}}>
        <MiniStat label="Tracking since" value={since||"—"}/>
        <MiniStat label="Current quarter" value={currentQuarterId?(currentQuarterId+(currentQuarter?.isQTD?" (QTD)":"")):"—"}/>
        <MiniStat label="Days captured" value={denom!=null?(daysCovered+" of "+denom):String(daysCovered)}/>
        <MiniStat label="Coverage" value={coveragePct+"%"} warn={coveragePct<25}/>
        <MiniStat label="First QoQ quarter" value={firstQoQQuarter||"—"} sub="QoQ unlocks here"/>
      </div>
    </>
  );
}

/* Quarter close/average on the quarter's OWN measure, falling back to the
   legacy floor-only fields for a payload that predates them. Reading the Min
   fields directly renders every quarter after 2026-07-27 as a dash, because
   that is when the source stopped publishing a floor — the prices kept
   arriving, just as a median. */
function qClose(q){
  if(!q)return null;
  return q.quarterClosePricePerHour!=null?q.quarterClosePricePerHour:q.quarterCloseMinPricePerHour;
}
function qAvg(q){
  if(!q)return null;
  return q.quarterAveragePricePerHour!=null?q.quarterAveragePricePerHour:q.quarterAverageMinPricePerHour;
}

function MiniStat({label,value,sub,warn}){
  return(
    <div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"8px 10px"}}>
      <div style={{...S.lbl,color:"#6b7280",fontSize:9}}>{label}</div>
      <div style={{fontSize:13,fontWeight:700,color:warn?"#b45309":"#111827",marginTop:3,lineHeight:1.1}}>{value}</div>
      {sub&&<div style={{fontSize:9,color:"#9ca3af",marginTop:2}}>{sub}</div>}
    </div>
  );
}

function QoQCard({short,c,sig}){
  const pct=c.qoqPct;
  const up=pct!=null&&pct>0;
  const down=pct!=null&&pct<0;
  const color=up?"#dc2626":down?"#059669":"#6b7280";
  const arrow=up?"▲":down?"▼":"•";
  const sigBg=sig==="loosening"?"#dcfce7":sig==="tightening"?"#fee2e2":sig==="stable"?"#f3f4f6":"#f3f4f6";
  const sigFg=sig==="loosening"?"#059669":sig==="tightening"?"#dc2626":sig==="stable"?"#6b7280":"#9ca3af";
  const sigLabel=sig==="loosening"?"loosening":sig==="tightening"?"tightening":sig==="stable"?"stable":null;
  // The two closes are printed side by side underneath. Across a change of
  // measure that line reads as a price move all by itself — $0.29 → $3.38 —
  // even with the percentage suppressed, so the card says what happened
  // instead of showing a bare arrow over an unexplained pair.
  const basisChanged=!!c.basisChanged;
  return(
    <div style={{background:"#fff",border:"0.5px solid "+(basisChanged?"#fde68a":"#e5e7eb"),borderRadius:8,padding:"10px 12px"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:6}}>
        <div style={{...S.lbl,color:"#6b7280",fontSize:9}}>
          {short} · QoQ {c.currentIsQTD&&<span style={{color:"#9ca3af",fontWeight:500}}>(QTD)</span>}
        </div>
        {sigLabel&&<span style={{fontSize:9,padding:"1px 6px",borderRadius:3,background:sigBg,color:sigFg,fontWeight:600,textTransform:"uppercase",letterSpacing:".04em"}}>{sigLabel}</span>}
      </div>
      {basisChanged?(
        <>
          <div style={{fontSize:11,fontWeight:700,color:"#b45309",marginTop:5,lineHeight:1.35}}>
            Measure changed between these quarters
          </div>
          <div style={{fontSize:10,color:"#92400e",marginTop:3,lineHeight:1.45}}>
            {c.priorQuarter} is the {FIN_BASIS_SHORT[c.priorBasis]||c.priorBasis} (${c.priorClose?.toFixed(2)}); {c.currentQuarter} is the {FIN_BASIS_SHORT[c.currentBasis]||c.currentBasis} (${c.currentClose?.toFixed(2)}).
            Different statistics — the gap between them is not a price move, so no QoQ is shown.
          </div>
          {c.providerDelta!=null&&<div style={{fontSize:10,color:"#9ca3af",marginTop:3}}>providers {fmtInt(c.providerDelta)}</div>}
        </>
      ):(
        <>
          <div style={{display:"flex",alignItems:"baseline",gap:6,marginTop:4}}>
            <span style={{fontSize:16,fontWeight:700,color}}>{arrow}&nbsp;{fmtPct(pct)}</span>
            <span style={{fontSize:11,color:"#6b7280"}}>close $/hr{c.currentBasis?" ("+FIN_BASIS_SHORT[c.currentBasis]+")":""}</span>
          </div>
          <div style={{fontSize:10,color:"#9ca3af",marginTop:3}}>
            {c.priorQuarter} ${c.priorClose?.toFixed(2)} → {c.currentQuarter} ${c.currentClose?.toFixed(2)}
            {c.providerDelta!=null&&<> · providers {fmtInt(c.providerDelta)}</>}
          </div>
        </>
      )}
      {c.lowCoverageFlag&&<div style={{fontSize:9,color:"#9ca3af",marginTop:2}}>Based on fewer captured days than the full quarter.</div>}
    </div>
  );
}

function QTDNowCard({short,cur,since,firstQoQQuarter}){
  const coveragePct=Math.round((cur.coverageRatioWithinQuarter||0)*100);
  return(
    <div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"10px 12px"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:6}}>
        <div style={{...S.lbl,color:"#0e7490",fontSize:9}}>
          {short} · QTD NOW
          {cur.isQTD&&<span style={{color:"#9ca3af",fontWeight:500,marginLeft:4}}>({cur.quarter})</span>}
        </div>
      </div>
      <div style={{display:"flex",alignItems:"baseline",gap:6,marginTop:4}}>
        <span style={{fontSize:16,fontWeight:700,color:"#059669"}}>{qClose(cur)!=null?"$"+qClose(cur).toFixed(2):"—"}</span>
        <span style={{fontSize:11,color:"#6b7280"}}>close $/hr{cur.priceBasis?" ("+FIN_BASIS_SHORT[cur.priceBasis]+")":""}</span>
      </div>
      <div style={{fontSize:10,color:"#9ca3af",marginTop:3}}>
        avg ${qAvg(cur)!=null?qAvg(cur).toFixed(2):"—"}
        {cur.quarterCloseProviderCount!=null&&<> · {cur.quarterCloseProviderCount} providers</>}
        {cur.quarterCloseSpreadMultiple!=null&&<> · spread {cur.quarterCloseSpreadMultiple.toFixed(1)}×</>}
      </div>
      <div style={{fontSize:10,color:"#9ca3af",marginTop:2}}>
        {cur.daysCoveredInQuarter}d observed · {coveragePct}% coverage
      </div>
      <div style={{fontSize:9,color:"#9ca3af",marginTop:4,borderTop:"0.5px dashed #e5e7eb",paddingTop:4}}>
        QoQ available after first completed prior quarter{firstQoQQuarter?(<> · first QoQ: <b style={{fontWeight:600,color:"#6b7280"}}>{firstQoQQuarter}</b></>):null}
      </div>
    </div>
  );
}

function CurrentQuarterSnapshotTable({trackedSKUs,currentQuarterBySku,firstQoQQuarter}){
  return(
    <div style={{border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden",background:"#fff",marginBottom:10}}>
      <div style={{padding:"9px 14px",borderBottom:"0.5px solid #f3f4f6",display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,flexWrap:"wrap"}}>
        <span style={{fontSize:11,fontWeight:600,color:"#111827"}}>Current quarter snapshot (QTD)</span>
        <span style={{fontSize:10,color:"#9ca3af"}}>
          real-only · QoQ comparison unavailable until a prior quarter completes{firstQoQQuarter?" ("+firstQoQQuarter+")":""}
        </span>
      </div>
      <div style={{overflowX:"auto"}}>
        <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
          <thead>
            <tr style={{background:"#fafafa"}}>
              <th style={gpuTh}>GPU</th>
              <th style={{...gpuTh,textAlign:"right"}}>QTD&nbsp;close&nbsp;$/hr</th>
              <th style={{...gpuTh,textAlign:"right"}}>QTD&nbsp;avg&nbsp;$/hr</th>
              <th style={{...gpuTh,textAlign:"right"}}>Providers</th>
              <th style={{...gpuTh,textAlign:"right"}}>Spread×</th>
              <th style={{...gpuTh,textAlign:"right"}}>Days&nbsp;observed</th>
              <th style={gpuTh}>Coverage</th>
              <th style={gpuTh}>Status</th>
            </tr>
          </thead>
          <tbody>
            {trackedSKUs.map(sku=>{
              const cur=currentQuarterBySku[sku];
              if(!cur){
                return(
                  <tr key={sku} style={{borderTop:"0.5px solid #f3f4f6"}}>
                    <td style={gpuTd}><span style={{fontWeight:600,color:"#111827"}}>{sku}</span></td>
                    <td colSpan="7" style={{...gpuTd,color:"#9ca3af"}}>no real snapshot yet</td>
                  </tr>
                );
              }
              const coveragePct=Math.round((cur.coverageRatioWithinQuarter||0)*100);
              const status=qtdStatusLabel(cur);
              const statusColor=status==="early tracking"?"#6b7280":status==="low coverage"?"#b45309":status==="building history"?"#0e7490":"#059669";
              return(
                <tr key={sku} style={{borderTop:"0.5px solid #f3f4f6"}}>
                  <td style={gpuTd}>
                    <div style={{fontWeight:600,color:"#111827"}}>{sku}</div>
                    <div style={{fontSize:10,color:"#9ca3af",marginTop:1}}>{cur.quarter}{cur.isQTD?" · QTD":""}</div>
                  </td>
                  <td style={{...gpuTd,textAlign:"right",color:"#059669",fontWeight:600}}
                      title={cur.priceBasis?"Measured as the "+FIN_BASIS_LABEL[cur.priceBasis]:undefined}>
                    {qClose(cur)!=null?"$"+qClose(cur).toFixed(2):"—"}
                    {cur.priceBasis&&<div style={{fontSize:9,fontWeight:500,color:cur.priceBasis==="median"?"#1d4ed8":"#9ca3af"}}>{FIN_BASIS_SHORT[cur.priceBasis]}</div>}
                  </td>
                  <td style={{...gpuTd,textAlign:"right",color:"#374151"}}>
                    {qAvg(cur)!=null?"$"+qAvg(cur).toFixed(2):"—"}
                  </td>
                  <td style={{...gpuTd,textAlign:"right",color:"#374151"}}>{cur.quarterCloseProviderCount??"—"}</td>
                  <td style={{...gpuTd,textAlign:"right",color:"#6b7280"}}>{cur.quarterCloseSpreadMultiple!=null?cur.quarterCloseSpreadMultiple.toFixed(1)+"×":"—"}</td>
                  <td style={{...gpuTd,textAlign:"right",color:"#374151"}}>{cur.daysCoveredInQuarter}</td>
                  <td style={{...gpuTd,color:"#6b7280",fontSize:11}}>
                    {coveragePct}% of {cur.quarterDayCount}d
                  </td>
                  <td style={{...gpuTd,color:statusColor,fontWeight:600,fontSize:11}}>{status}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function QoQComparisonTable({trackedSKUs,qoq,series,signals,currentQuarterBySku}){
  return(
    <div style={{border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden",background:"#fff",marginBottom:10}}>
      <div style={{padding:"9px 14px",borderBottom:"0.5px solid #f3f4f6",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <span style={{fontSize:11,fontWeight:600,color:"#111827"}}>Quarter-close comparison (prior vs current)</span>
        <span style={{fontSize:10,color:"#9ca3af"}}>current = last real snapshot in quarter (QTD if in progress)</span>
      </div>
      <div style={{overflowX:"auto"}}>
        <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
          <thead>
            <tr style={{background:"#fafafa"}}>
              <th style={gpuTh}>GPU</th>
              <th style={{...gpuTh,textAlign:"right"}}>Prior&nbsp;close&nbsp;$/hr</th>
              <th style={{...gpuTh,textAlign:"right"}}>Current&nbsp;close&nbsp;$/hr</th>
              <th style={{...gpuTh,textAlign:"right"}}>QoQ&nbsp;Δ</th>
              <th style={{...gpuTh,textAlign:"right"}}>Prior&nbsp;providers</th>
              <th style={{...gpuTh,textAlign:"right"}}>Current&nbsp;providers</th>
              <th style={{...gpuTh,textAlign:"right"}}>QoQ&nbsp;Δ&nbsp;providers</th>
              <th style={{...gpuTh,textAlign:"right"}}>Prior&nbsp;spread×</th>
              <th style={{...gpuTh,textAlign:"right"}}>Current&nbsp;spread×</th>
              <th style={{...gpuTh,textAlign:"right"}}>QoQ&nbsp;Δ&nbsp;spread</th>
              <th style={gpuTh}>Coverage</th>
              <th style={gpuTh}>Trend</th>
            </tr>
          </thead>
          <tbody>
            {trackedSKUs.map(sku=>{
              const c=qoq[sku];
              const cur=currentQuarterBySku[sku];
              const coverageText=cur?(Math.round((cur.coverageRatioWithinQuarter||0)*100)+"% of "+cur.quarterDayCount+"d"):"—";
              // Across the change of measure the two closes are different
              // statistics. The QoQ cell is already blank; this puts the
              // refusal into words, and stops the Trend cell calling a
              // complete prior quarter "QTD only".
              const basisWhy=c?.basisChanged
                ?"Not comparable: "+c.priorQuarter+" closes on the "+FIN_BASIS_LABEL[c.priorBasis]+", "+c.currentQuarter+" on the "+FIN_BASIS_LABEL[c.currentBasis]+". The source changed what it publishes; the gap between the two is a change of measure, not a price move."
                :null;
              const trendLabel=(()=>{
                const sig=signals[sku];
                if(basisWhy)return <span style={{color:"#b45309"}} title={basisWhy}>measure changed</span>;
                if(!sig||sig==="insufficient-data")return <span style={{color:"#9ca3af"}}>{c?.status==="ok"?"—":"QTD only"}</span>;
                const color=sig==="loosening"?"#059669":sig==="tightening"?"#dc2626":"#6b7280";
                return <span style={{color,fontWeight:600,textTransform:"capitalize"}}>{sig}</span>;
              })();
              return(
                <tr key={sku} style={{borderTop:"0.5px solid #f3f4f6"}}>
                  <td style={gpuTd}><span style={{fontWeight:600,color:"#111827"}}>{sku}</span></td>
                  <td style={{...gpuTd,textAlign:"right",color:"#374151"}}>
                    {c?.priorClose!=null?"$"+c.priorClose.toFixed(2):"—"}
                    {c?.priorBasis&&<div style={{fontSize:9,fontWeight:500,color:c.priorBasis==="median"?"#1d4ed8":"#9ca3af"}}>{FIN_BASIS_SHORT[c.priorBasis]}</div>}
                  </td>
                  <td style={{...gpuTd,textAlign:"right",color:"#059669",fontWeight:600}}>
                    {c?.currentClose!=null?"$"+c.currentClose.toFixed(2):(qClose(cur)!=null?"$"+qClose(cur).toFixed(2):"—")}
                    {(c?.currentIsQTD||cur?.isQTD)&&<span style={{fontSize:9,color:"#9ca3af",fontWeight:500,marginLeft:3}}>QTD</span>}
                    {(c?.currentBasis||cur?.priceBasis)&&<div style={{fontSize:9,fontWeight:500,color:(c?.currentBasis||cur?.priceBasis)==="median"?"#1d4ed8":"#9ca3af"}}>{FIN_BASIS_SHORT[c?.currentBasis||cur?.priceBasis]}</div>}
                  </td>
                  <td style={{...gpuTd,textAlign:"right"}} title={basisWhy||undefined}><QoQCell v={c?.qoqPct} suffix="%"/></td>
                  <td style={{...gpuTd,textAlign:"right",color:"#6b7280"}}>{c?.priorProviders??"—"}</td>
                  <td style={{...gpuTd,textAlign:"right",color:"#374151"}}>{c?.currentProviders??cur?.quarterCloseProviderCount??"—"}</td>
                  <td style={{...gpuTd,textAlign:"right"}}><QoQCell v={c?.providerDelta} integer/></td>
                  <td style={{...gpuTd,textAlign:"right",color:"#6b7280"}}>{c?.priorSpread!=null?c.priorSpread.toFixed(1)+"×":"—"}</td>
                  <td style={{...gpuTd,textAlign:"right",color:"#374151"}}>{c?.currentSpread!=null?c.currentSpread.toFixed(1)+"×":cur?.quarterCloseSpreadMultiple!=null?cur.quarterCloseSpreadMultiple.toFixed(1)+"×":"—"}</td>
                  <td style={{...gpuTd,textAlign:"right"}}><QoQCell v={c?.spreadDelta}/></td>
                  <td style={{...gpuTd,color:"#6b7280",fontSize:11}}>
                    {coverageText}
                  </td>
                  <td style={{...gpuTd}}>{trendLabel}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function QoQCell({v,suffix,integer}){
  if(v==null||!isFinite(v))return <span style={{color:"#9ca3af"}}>—</span>;
  const up=v>0;
  const down=v<0;
  const color=up?"#dc2626":down?"#059669":"#6b7280";
  const formatted=integer?fmtInt(v):(v>0?"+":"")+v.toFixed(suffix==="%"?1:2);
  return <span style={{color,fontWeight:600}}>{formatted}{suffix||""}</span>;
}

/* ─── GPU History Block (daily) ─────────────────────────────
   Trend cards + history comparison table + sparklines
   Reads /api/gpu-hardware-pricing-history (layers on top of the
   canonical day:YYYY-MM-DD snapshots written by /api/history-capture
   and /api/gpu-hardware-pricing-history-refresh). */
const GPU_HISTORY_TREND_SKUS=["Nvidia H100","Nvidia H200","Nvidia B200","Nvidia A100"];

function GPUHistoryBlock({hist,histErr,hideHeader}){
  // Hard-failure fallback — history service down, but we keep the rest of the tab alive.
  if(histErr){
    return(
      <div style={{background:"#f9fafb",border:"1px dashed #d1d5db",borderRadius:8,padding:"14px 16px"}}>
        {!hideHeader&&<div style={{...S.lbl,color:"#0e7490",marginBottom:6}}>GPU Pricing History</div>}
        <div style={{fontSize:11,color:"#6b7280"}}>History service temporarily unavailable — live embed below still loads.</div>
      </div>
    );
  }
  // Loading skeleton
  if(!hist){
    return(
      <div>
        {!hideHeader&&<div style={{...S.lbl,color:"#0e7490",marginBottom:8}}>GPU Pricing History</div>}
        <Shimmer rows={3}/>
      </div>
    );
  }

  // This view reads a 60-capture window, so its earliest date is where the
  // WINDOW opens, not where tracking began. Labelled "tracking since", it put
  // 2026-07-23 on the same tab as the header's 2026-04-21. The start of
  // tracking is stated once, in the tab header, from the full-history scan.
  const viewFrom=hist.trackingSinceDate;
  const latest=hist.latestDate;
  // Days whose capture actually holds GPU rows — the server no longer counts
  // a capture that came back empty — so this matches the dates drawn.
  const days=hist.daysWithGPU||0;
  const d7=hist.comparisons?.d7||{};
  const d30=hist.comparisons?.d30||{};
  const signals=hist.signals||{};
  // What each signal was classified ON. A stretched comparator is no longer
  // refused — the 26-day move across the capture gap is a real like-for-like
  // price change — so the badge must name the span it rests on rather than sit
  // under a "7D change" heading implying seven. `label` is the signal as it
  // should be read aloud ("loosening · 26d"); `reason` is the full sentence.
  const signalBasis=hist.signalBasis||{};
  const series=hist.series||{};
  const latestBySku=hist.latest||{};
  const trackedSKUs=hist.trackedSKUs||[];
  // Prices come from the resolved headline (dailyPrice / dailyBasis), never
  // minPricePerHour: the source stopped publishing a floor on 2026-07-28, so
  // that field is empty for every recent day and the columns read as dashes
  // while prices kept arriving. The column is named from the measure the
  // latest points carry; if SKUs disagree, each cell names its own.
  const latestBases=new Set(trackedSKUs.map(s=>latestBySku[s]?.dailyBasis).filter(Boolean));
  const latestBasis=latestBases.size===1?[...latestBases][0]:null;
  const latestPriceHeading="Latest "+(latestBasis?FIN_BASIS_SHORT[latestBasis]+" ":"")+"$/hr";
  // Only the range→median change explains a blank spread; any other change
  // (or a mixed day) must not put its date under that sentence.
  const basisChangeDate=(hist.basisTimeline?.changes||[]).find(ch=>ch.from==="floor"&&ch.to==="median")?.effectiveDate||null;
  const gapAfter=new Set((hist.significantCaptureGaps||[]).map(g=>g.afterDate));

  // Empty-state: index exists but no snapshots had a gpu block yet.
  if(!days){
    return(
      <div style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:10,padding:"14px 16px"}}>
        {!hideHeader&&<div style={{...S.lbl,color:"#0e7490",marginBottom:6}}>GPU Pricing History</div>}
        <div style={{fontSize:12,color:"#111827",fontWeight:500}}>Tracking starts with the next daily capture</div>
        <div style={{fontSize:11,color:"#6b7280",marginTop:3}}>
          Daily snapshots of strategic GPU pricing will accumulate here. 7D and 30D comparisons become available once enough history is captured.
        </div>
      </div>
    );
  }

  return(
    <div>
      {/* Header — suppressed when rendered inside the history shell */}
      {!hideHeader&&(
        <div style={{display:"flex",alignItems:"baseline",justifyContent:"space-between",marginBottom:8,flexWrap:"wrap",gap:6}}>
          <div>
            <div style={{...S.lbl,color:"#0e7490"}}>GPU Pricing History</div>
            <div style={{fontSize:11,color:"#9ca3af",marginTop:2}}>
              Daily view from <b style={{color:"#6b7280",fontWeight:600}}>{viewFrom||"—"}</b>
              {latest&&viewFrom&&latest!==viewFrom&&<> to <b style={{color:"#6b7280",fontWeight:600}}>{latest}</b></>}
              {" · "}{days} day{days===1?"":"s"} captured
            </div>
          </div>
        </div>
      )}
      {hideHeader&&(
        <div style={{fontSize:11,color:"#9ca3af",marginBottom:8}}>
          Raw daily view · <b style={{color:"#6b7280",fontWeight:600}}>{viewFrom||"—"}</b>
          {latest&&viewFrom&&latest!==viewFrom&&<> to <b style={{color:"#6b7280",fontWeight:600}}>{latest}</b></>}
          {" · "}{days} day{days===1?"":"s"} captured
        </div>
      )}

      {/* Trend cards — 7D change in the headline $/hr per strategic SKU */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(180px,1fr))",gap:8,marginBottom:10}}>
        {GPU_HISTORY_TREND_SKUS.map(sku=>{
          const c=d7[sku];
          const latestPt=latestBySku[sku];
          const short=sku.replace(/^Nvidia\s+/i,"");
          const nowTxt=latestPt?.dailyPrice!=null
            ?"now $"+latestPt.dailyPrice.toFixed(2)+(latestPt.dailyBasis?" "+FIN_BASIS_SHORT[latestPt.dailyBasis]:"")
            :null;
          // The supply signal is classified on whatever comparator exists, so
          // it survives the stretched window that keeps the 7D FIGURE off this
          // card. It is drawn in both branches, named with the span it rests
          // on: a blank card with no badge told the reader nothing while the
          // server had already made the call.
          const sig=signals[sku];
          const sb=signalBasis[sku]||null;
          const sigLabel=sig==="loosening"||sig==="tightening"||sig==="stable"?((sb&&sb.label)||sig):null;
          const sigBg=sig==="loosening"?"#dcfce7":sig==="tightening"?"#fee2e2":sig==="stable"?"#f3f4f6":"#f3f4f6";
          const sigFg=sig==="loosening"?"#059669":sig==="tightening"?"#dc2626":sig==="stable"?"#6b7280":"#9ca3af";
          const sigBadge=sigLabel
            ?<span title={(sb&&sb.reason)||undefined} style={{fontSize:9,padding:"1px 6px",borderRadius:3,background:sigBg,color:sigFg,fontWeight:600,textTransform:"uppercase",letterSpacing:".04em"}}>{sigLabel}</span>
            :null;
          // Refused exactly as the table below refuses it. Across the capture
          // gap the nearest earlier day is 26 days back, and printing that
          // move — or its provider change — under "7D" is the mislabel.
          const why=dailyDeltaRefusal(c,7,true);
          if(why){
            const sub=!c||c.status!=="ok"
              ?"no capture a week before the latest yet"
              :c.windowStretched
                ?"nearest earlier capture is "+c.actualSpanDays+" days back ("+c.priorDate+")"
                :"the price measure changed in between";
            return(
              <div key={sku} style={{background:"#fafafa",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"10px 12px"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:6}}>
                  <div style={{...S.lbl,color:"#6b7280",fontSize:9}}>{short} · 7D change</div>
                  {sigBadge}
                </div>
                <div title={why} style={{fontSize:12,fontWeight:600,color:"#9ca3af",marginTop:4}}>{!c||c.status!=="ok"?"not enough data yet":"no 7-day comparison"}</div>
                <div style={{fontSize:10,color:"#9ca3af",marginTop:2}}>{sub}</div>
                {nowTxt&&<div style={{fontSize:10,color:"#9ca3af",marginTop:2}}>{nowTxt}</div>}
              </div>
            );
          }
          const pct=c.priceDeltaPct;
          const providerDelta=c.providerDelta;
          const up=pct!=null&&pct>0;
          const down=pct!=null&&pct<0;
          const color=up?"#dc2626":down?"#059669":"#6b7280";
          const arrow=up?"▲":down?"▼":"•";
          return(
            <div key={sku} style={{background:"#fff",border:"0.5px solid #e5e7eb",borderRadius:8,padding:"10px 12px"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:6}}>
                <div style={{...S.lbl,color:"#6b7280",fontSize:9}}>{short} · 7D change</div>
                {sigBadge}
              </div>
              <div style={{display:"flex",alignItems:"baseline",gap:6,marginTop:4}}>
                <span style={{fontSize:16,fontWeight:700,color}}>{arrow}&nbsp;{pct==null?"—":(pct>0?"+":"")+pct.toFixed(1)+"%"}</span>
                <span style={{fontSize:11,color:"#6b7280"}}>{c.priceBasis?FIN_BASIS_SHORT[c.priceBasis]+" ":""}$/hr</span>
              </div>
              <div style={{fontSize:10,color:"#9ca3af",marginTop:3}}>
                {nowTxt||"—"}
                {providerDelta!=null&&<> · providers {providerDelta>0?"+":""}{providerDelta}</>}
              </div>
            </div>
          );
        })}
      </div>

      {/* Legend for the badge's span suffix. A badge reads "loosening · 26d"
         whenever the nearest earlier capture is further back than the seven
         days the card is headed with, so the key ships with the marker rather
         than leaving a number on screen with nothing to read it by. */}
      {GPU_HISTORY_TREND_SKUS.some(sku=>signalBasis[sku]&&signalBasis[sku].label&&signalBasis[sku].spanDays!=null&&signalBasis[sku].spanDays!==7)&&(
        <div style={{fontSize:10,color:"#9ca3af",marginTop:-4,marginBottom:10,lineHeight:1.5}}>
          A badge reading <b style={{color:"#6b7280",fontWeight:600}}>signal · Nd</b> was classified on a comparison spanning N days, not the 7 the card is headed with: the nearest earlier capture sits a different distance back. The move itself is like-for-like — hover the badge for the dates and the measure.
        </div>
      )}

      {/* Strategic history comparison table */}
      <div style={{border:"0.5px solid #e5e7eb",borderRadius:8,overflow:"hidden",background:"#fff",marginBottom:10}}>
        <div style={{padding:"9px 14px",borderBottom:"0.5px solid #f3f4f6",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <span style={{fontSize:11,fontWeight:600,color:"#111827"}}>Strategic SKU history</span>
          <span style={{fontSize:10,color:"#9ca3af"}}>latest vs 7 / 30 days earlier · hover a blank for why · loosening = more providers or a lower price</span>
        </div>
        <div style={{overflowX:"auto"}}>
          <table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
            <thead>
              <tr style={{background:"#fafafa"}}>
                <th style={gpuTh}>GPU</th>
                <th style={{...gpuTh,textAlign:"right"}} title={latestBasis?"Measured as the "+FIN_BASIS_LABEL[latestBasis]:undefined}>{latestPriceHeading}</th>
                <th style={{...gpuTh,textAlign:"right"}}>7D&nbsp;Δ</th>
                <th style={{...gpuTh,textAlign:"right"}}>30D&nbsp;Δ</th>
                <th style={{...gpuTh,textAlign:"right"}}>Providers</th>
                <th style={{...gpuTh,textAlign:"right"}}>7D&nbsp;Δ&nbsp;providers</th>
                <th style={{...gpuTh,textAlign:"right"}}
                    title={"Ceiling ÷ floor of the vendor price range."+(basisChangeDate?" The source publishes a single median instead of a range from "+basisChangeDate+", so later days have no spread.":"")}>Spread×</th>
                <th style={{...gpuTh,textAlign:"right"}}
                    title="Daily price on the latest measure across this view. Earlier days on a different measure are left out, and the line breaks where the daily capture has a gap.">Trend</th>
              </tr>
            </thead>
            <tbody>
              {trackedSKUs.map(sku=>{
                const pts=series[sku]||[];
                const latestPt=latestBySku[sku];
                const c7=d7[sku];
                const c30=d30[sku];
                return(
                  <tr key={sku} style={{borderTop:"0.5px solid #f3f4f6"}}>
                    <td style={gpuTd}><span style={{fontWeight:600,color:"#111827"}}>{sku}</span></td>
                    <td style={{...gpuTd,textAlign:"right",color:"#059669",fontWeight:600}}
                        title={latestPt?.dailyBasis?"Measured as the "+FIN_BASIS_LABEL[latestPt.dailyBasis]+" · captured "+latestPt.date:undefined}>
                      {latestPt?.dailyPrice!=null?"$"+latestPt.dailyPrice.toFixed(2):"—"}
                      {!latestBasis&&latestPt?.dailyBasis&&<div style={{fontSize:9,fontWeight:500,color:latestPt.dailyBasis==="median"?"#1d4ed8":"#9ca3af"}}>{FIN_BASIS_SHORT[latestPt.dailyBasis]}</div>}
                    </td>
                    <td style={{...gpuTd,textAlign:"right"}}><DeltaCell c={c7} nDays={7} field="priceDeltaPct" suffix="%"/></td>
                    <td style={{...gpuTd,textAlign:"right"}}><DeltaCell c={c30} nDays={30} field="priceDeltaPct" suffix="%"/></td>
                    <td style={{...gpuTd,textAlign:"right",color:"#374151"}}>{latestPt?.providerCount??"—"}</td>
                    <td style={{...gpuTd,textAlign:"right"}}><DeltaCell c={c7} nDays={7} field="providerDelta" suffix="" integer/></td>
                    <td style={{...gpuTd,textAlign:"right",color:"#6b7280"}}>{latestPt?.spreadMultiple?latestPt.spreadMultiple.toFixed(1)+"×":"—"}</td>
                    <td style={{...gpuTd,textAlign:"right"}}><Sparkline pts={pts} gapAfter={gapAfter}/></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Textual signal summary — only show when data-grounded.
         A stretched comparator is now classified rather than refused, so a
         26-day move can reach this strip. Under a fixed "Signal (7D)" heading
         that is a mislabel, so the heading names the span actually summarised
         and any message off a different one carries its own. */}
      {(() => {
        const msgs=[];
        const spans=new Set();
        for(const sku of GPU_HISTORY_TREND_SKUS){
          const c=d7[sku];
          const sig=signals[sku];
          if(!c||c.status!=="ok"||!sig||sig==="insufficient-data")continue;
          const short=sku.replace(/^Nvidia\s+/i,"");
          const sb=signalBasis[sku];
          const span=(sb&&sb.spanDays!=null?sb.spanDays:c.actualSpanDays)??7;
          const spanTag=span===7?"":" over "+span+"d";
          if(sig==="loosening"){
            const parts=[];
            if(c.priceDeltaPct!=null&&c.priceDeltaPct<=-2)parts.push((FIN_BASIS_SHORT[c.priceBasis]||"price")+" "+c.priceDeltaPct.toFixed(1)+"%");
            if(c.providerDelta!=null&&c.providerDelta>0)parts.push("+"+c.providerDelta+" providers");
            if(parts.length){msgs.push(short+" loosening ("+parts.join(" · ")+spanTag+")");spans.add(span);}
          } else if(sig==="tightening"){
            const parts=[];
            if(c.priceDeltaPct!=null&&c.priceDeltaPct>=2)parts.push((FIN_BASIS_SHORT[c.priceBasis]||"price")+" +"+c.priceDeltaPct.toFixed(1)+"%");
            if(c.providerDelta!=null&&c.providerDelta<0)parts.push(c.providerDelta+" providers");
            if(parts.length){msgs.push(short+" tightening ("+parts.join(" · ")+spanTag+")");spans.add(span);}
          }
        }
        if(!msgs.length)return null;
        const heading=spans.size===1?"Signal ("+[...spans][0]+"D):":"Signal (nearest comparator):";
        return(
          <div style={{background:"#fef3c7",border:"0.5px solid #fde68a",borderRadius:6,padding:"8px 12px",fontSize:11,color:"#92400e",marginBottom:6}}>
            <b style={{fontWeight:600}}>{heading}</b> {msgs.join(" · ")}
          </div>
        );
      })()}
    </div>
  );
}

/* Why a 7D / 30D cell is blank, in words for its tooltip. Whether two days
   make a comparison at all is the server's call — windowStretched (the
   nearest earlier capture is far older than the window asked for) and
   basisChanged (the two days measure different things). This only says so.
   The table used to ignore windowStretched and print a 26-day provider move
   under "7D Δ providers". */
function dailyDeltaRefusal(c,nDays,isPrice){
  if(!c||c.status!=="ok")return "No capture "+nDays+" or more days before the latest one yet.";
  if(c.windowStretched){
    return "No "+nDays+"-day comparison: the nearest capture "+nDays+" or more days before "+c.latestDate+" is "+c.priorDate+
      ", "+c.actualSpanDays+" days earlier, because the daily capture has a gap.";
  }
  if(isPrice&&c.basisChanged){
    return "Not comparable: "+c.priorDate+" is measured as the "+FIN_BASIS_LABEL[c.priorBasis]+", "+c.latestDate+" as the "+
      FIN_BASIS_LABEL[c.latestBasis]+". The source changed what it publishes; the difference is a change of measure, not a price move.";
  }
  return null;
}

function DeltaCell({c,field,suffix,integer,nDays}){
  const why=dailyDeltaRefusal(c,nDays,field==="priceDeltaPct");
  if(why||c[field]==null){
    return <span style={{color:"#9ca3af"}} title={why||"No value on one side of the comparison."}>—</span>;
  }
  const v=c[field];
  const up=v>0;
  const down=v<0;
  const color=up?"#dc2626":down?"#059669":"#6b7280";
  const formatted=integer?(v>0?"+":"")+v:(v>0?"+":"")+v.toFixed(1);
  return <span style={{color,fontWeight:600}}>{formatted}{suffix}</span>;
}

/* Daily price on the latest measure only.
   It used to plot minPricePerHour, which the source stopped publishing on
   2026-07-28 — so under "Trend (60d)" it drew just the five floor days at the
   start of the window (07-23 → 07-27) and presented them as the trend. It now
   plots the resolved headline, but only the trailing run on the measure the
   latest point carries: joining a ~$0.40 floor to a ~$3.39 median would draw
   a leap that is a change of units, not a price move.
   x is by calendar date, and the line breaks after any day the server lists
   as the start of a significant capture gap, so an outage is not drawn as a
   straight-line price path. */
function Sparkline({pts,gapAfter,w=80,h=22}){
  const dash=<span style={{color:"#d1d5db",fontSize:10}}>—</span>;
  if(!pts||pts.length<2)return dash;
  const basis=pts[pts.length-1].dailyBasis;
  if(!basis)return dash;
  // Unpriced days carry no basis and do not end the run; a day on the other
  // measure does.
  let start=pts.length-1;
  while(start>0&&(pts[start-1].dailyBasis===basis||pts[start-1].dailyBasis==null))start--;
  const run=pts.slice(start).filter(p=>p.dailyBasis===basis&&typeof p.dailyPrice==="number"&&isFinite(p.dailyPrice));
  if(run.length<2)return dash;
  const ts=run.map(p=>Date.parse(p.date+"T00:00:00Z"));
  const vals=run.map(p=>p.dailyPrice);
  const t0=ts[0];
  const tSpan=(ts[ts.length-1]-t0)||1;
  const min=Math.min.apply(null,vals);
  const max=Math.max.apply(null,vals);
  const range=max-min||1;
  const pad=2;
  const segs=[[]];
  run.forEach((p,i)=>{
    const x=pad+(w-pad*2)*((ts[i]-t0)/tSpan);
    const y=pad+(h-pad*2)*(1-(vals[i]-min)/range);
    segs[segs.length-1].push([x,y]);
    if(gapAfter&&gapAfter.has(p.date)&&i<run.length-1)segs.push([]);
  });
  const lastV=vals[vals.length-1];
  const firstV=vals[0];
  const trendColor=lastV>firstV?"#dc2626":lastV<firstV?"#059669":"#6b7280";
  return(
    <svg width={w} height={h} style={{display:"inline-block",verticalAlign:"middle"}}>
      <title>{FIN_BASIS_SHORT[basis]+" $/hr, "+run[0].date+" to "+run[run.length-1].date+" · "+run.length+" days"}</title>
      {segs.map((s,i)=>s.length>1
        ?<polyline key={i} points={s.map(([x,y])=>x.toFixed(1)+","+y.toFixed(1)).join(" ")} fill="none" stroke={trendColor} strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
        :<circle key={i} cx={s[0][0].toFixed(1)} cy={s[0][1].toFixed(1)} r="1" fill={trendColor}/>)}
    </svg>
  );
}

/* ═══════════════════════════════════════════════════════
   EMBEDDED: OpenRouter Live Rankings — native "Top Models"
   weekly stacked-bar chart, fed by /api/openrouter-chart-weekly.
═══════════════════════════════════════════════════════ */

/* ═══════════════════════════════════════════════════════
   TAB: Pricing History

   Hand-written shell, like App() below, holding two pieces that already
   existed but had no tab of their own:

     - ModelPricingHistoryBlock ("Quarterly Model Pricing by Company"), moved
       off the Model Pricing tab where it sat between the share signal and the
       live embed. The block itself is untouched: it takes no props, owns its
       fetch and its state, and renders exactly as it did there.

     - PPTHistoryIframe, the Open Router Pricing History embed, copied from
       google-dash js/dashboard.jsx lines 4950-4970 with its render wrapper
       from 5168-5177. In google-dash that wrapper sits on the AI Adoption tab,
       which this dashboard does not carry — which is why the original split
       left the embed behind although its proxy came across. Only the wrapper's
       indentation changed, to match this shell's nesting.

   The embed reverse-proxies pricepertoken.com/pricing-history through
   /api/pricepertoken-history-proxy, which rewrites the page's API base to
   /ppt-api. functions/ppt-api/[[path]].js therefore ships with it: without
   that route the frame loads a 200 document whose every data call 404s, and
   the proxy's error suppression means nothing visible reports the failure.

   Two height mechanisms drive the frame — PPTHistoryIframe's own listener and
   the inline one in index.html. Both compute the same value, and google-dash
   ships both; the duplication is carried over rather than tidied away.
═══════════════════════════════════════════════════════ */
function PPTHistoryIframe(){
  const [h,setH]=useState(920);
  const bucket=useEmbedBucket();
  useEffect(()=>{
    function onMsg(e){
      const d=e&&e.data;
      if(d&&d.__ppt==="history-height"&&typeof d.height==="number"){
        setH(Math.max(300,Math.ceil(d.height)));
      }
    }
    window.addEventListener("message",onMsg);
    return()=>window.removeEventListener("message",onMsg);
  },[]);
  return(
    <iframe
      src={"/api/pricepertoken-history-proxy?v="+bucket}
      title="Open Router Pricing History"
      loading="lazy"
      style={{border:0,display:"block",width:"100%",height:h,transition:"height .2s ease"}}
    />
  );
}

function PricingHistoryTab(){
  return(
    <>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
        <div style={{display:"flex",alignItems:"center",gap:8}}>
          <Pill text="Pricing History · quarterly by company or open vs proprietary + pricepertoken.com history" bg="#ecfeff" color="#0e7490"/>
        </div>
      </div>

      <ModelPricingHistoryBlock/>

      {/* PricePerToken — Open Router Pricing History embed */}
      <div style={{marginTop:20,marginBottom:20}}>
        <div style={{...S.lbl,marginBottom:8}}>Open Router Pricing History</div>
        <div style={{borderRadius:8,overflow:"hidden",border:"0.5px solid #e5e7eb",background:"#fff"}}>
          <PPTHistoryIframe/>
        </div>
        <div style={{fontSize:10,color:"#9ca3af",marginTop:5}}>
          Source: pricepertoken.com/pricing-history · reverse-proxied
        </div>
      </div>
    </>
  );
}

/* ═══════════════════════════════════════════════════════
   ROOT

   This function and PricingHistoryTab above are the hand-written parts of this
   file. Everything else is a byte-for-byte copy of ceekay-munshot/google-dash
   @ 863c950: its js/dashboard.jsx lines 1-208 and 270-3555, which occupy lines
   1-208 and 209-3504 here, plus PPTHistoryIframe from its lines 4950-4970 — a
   second, out-of-range splice taken so the pricing-history embed could come
   across with the block it belongs to. Nothing was refactored, reformatted or
   "improved": the pricing tabs must render identically in both dashboards,
   because they read the same KV store through the same endpoints. If a section
   looks wrong here, it most likely looks the same way in google-dash, and the
   fix belongs there first.

   Known exceptions: the Price Resilience badge wording, this header's
   timestamp, and the not-current notes (see AUTO-REFRESH) were fixed here
   first. README.md's divergence section records what has moved out of parity
   and why.

   google-dash's App() carried seven tabs plus an Alphabet-specific KPI strip,
   the OpenRouterLiveEmbed hero and OpenRouterProviderRollupChart. Those belong
   to its AI Adoption story, not to price tracking, so this shell drops them and
   keeps Model Pricing, GPU Hardware Pricing and Pricing History. The header
   markup, tab button styles, S.card wrapper and footer styling are otherwise
   unchanged — only the title text, the tab list and the footer source line
   differ.
═══════════════════════════════════════════════════════ */
export default function App(){
  const[tab,setTab]=useState("pricing");
  const[refreshTick,setRefreshTick]=useState(0);

  // The header's timestamp. It was first a build-time literal (the `LIVE`
  // fixture's fetchedAt, since removed —
  // "Apr 11 2026 · 17:45 UTC") that was stale for every visitor from the day it
  // was written, then the moment a refresh STARTED — which read as "these
  // figures are from now" even when every fetch after it failed. It is now the
  // last time a block actually received figures, reported through
  // useUpdateHealth. Monotonic: a slow response landing late cannot wind it back.
  const[updatedAt,setUpdatedAt]=useState(null);
  const reportUpdate=useCallback(t=>setUpdatedAt(p=>p!=null&&p>=t?p:t),[]);

  // See AUTO-REFRESH. lastRefresh is the single clock both triggers read, so
  // coming back to the page and the timer can never double-fire.
  const[ticks,setTicks]=useState({dataTick:0,embedTick:0});
  // Memoised so a reported update re-renders App without handing every block
  // a new context value.
  const refreshCtx=useMemo(()=>({...ticks,reportUpdate}),[ticks,reportUpdate]);
  const lastRefresh=useRef(Date.now());
  useEffect(()=>{
    const refresh=(withEmbeds)=>{
      lastRefresh.current=Date.now();
      setTicks(t=>({dataTick:t.dataTick+1,embedTick:withEmbeds?t.embedTick+1:t.embedTick}));
    };
    const due=()=>Date.now()-lastRefresh.current>=REFRESH_EVERY_MS;
    // Checked every minute rather than one ten-minute setInterval, so a page
    // that slept (laptop lid, throttled background tab) catches up promptly.
    const timer=setInterval(()=>{
      if(document.visibilityState==="visible"&&due())refresh(false);
    },60*1000);
    // Returning to a page that sat hidden: the reader was not looking, so this
    // is the one moment the embeds may reload too.
    const onVisible=()=>{
      if(document.visibilityState==="visible"&&due())refresh(true);
    };
    document.addEventListener("visibilitychange",onVisible);
    return()=>{clearInterval(timer);document.removeEventListener("visibilitychange",onVisible);};
  },[]);

  const[allPressed,setAllPressed]=useState(false);
  // google-dash computed anyBusy from the OpenRouter / Radar / Trends usePanel
  // panels that its header owned. This dashboard has no shared usePanel panels:
  // ModelPricingTab and GPUHardwarePricingTab each own their fetches, and
  // /api/radar and /api/trends are not deployed here. There is therefore no
  // shared busy state to read, so the button never enters its waiting style.
  const anyBusy=false;

  function refreshAll(){
    setAllPressed(true);
    setTimeout(()=>setAllPressed(false),180);
    // The tabs manage their own fetches, so there is no panel refresher to call.
    // Bumping the tick changes the React key on the active tab, which remounts
    // it and re-runs every fetch that tab owns — the same effect the panel
    // refreshers had in google-dash, reached a different way.
    setRefreshTick(t=>t+1);
    lastRefresh.current=Date.now(); // a manual refresh resets the auto-refresh clock
  }

  const TABS=[
    {id:"pricing", label:"Model Pricing"},
    {id:"gpu",     label:"GPU Hardware Pricing"},
    {id:"history", label:"Pricing History"},
  ];

  return(
    <div style={{fontFamily:"system-ui,sans-serif",background:"#f5f5f3",padding:16}}>

      {/* Header */}
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:14}}>
        <div>
          <div style={{fontSize:15,fontWeight:600,color:"#111827"}}>AI Compute Pricing</div>
          <div style={{fontSize:11,color:"#9ca3af",marginTop:2}}>
            {updatedAt!=null?<>Last loaded {utcLabel(updatedAt)} · updates automatically</>:"Updates automatically"}
          </div>
        </div>
        <button onClick={refreshAll} disabled={anyBusy}
          style={{fontSize:12,padding:"8px 16px",border:"none",borderRadius:8,background:anyBusy?"#374151":"#111827",color:"#fff",cursor:anyBusy?"wait":"pointer",fontFamily:"inherit",fontWeight:500,display:"inline-flex",alignItems:"center",gap:8,transform:allPressed?"scale(0.96)":"scale(1)",opacity:anyBusy?0.9:1,transition:"transform .12s ease, background .18s, opacity .18s"}}>
          {anyBusy?(<><Spin size={11} color="#fff"/> Refreshing…</>):"↻  Refresh all"}
        </button>
      </div>

      {/* Tab bar */}
      <div style={{display:"flex",gap:4,marginBottom:12}}>
        {TABS.map(t=>(
          <button key={t.id} onClick={()=>setTab(t.id)}
            style={{fontSize:12,padding:"7px 18px",border:"0.5px solid "+(tab===t.id?"#111827":"#e5e7eb"),borderRadius:8,background:tab===t.id?"#111827":"#fff",color:tab===t.id?"#fff":"#374151",cursor:"pointer",fontFamily:"inherit",fontWeight:500,display:"inline-flex",alignItems:"center",gap:6}}>
            {t.label}
            {t.panel?.busy&&<Spin size={10} color={tab===t.id?"#fff":"#3b82f6"}/>}
          </button>
        ))}
      </div>

      {/* Active tab */}
      <DataRefreshContext.Provider value={refreshCtx}>
      <div style={S.card}>
        {tab==="pricing"&&<ModelPricingTab key={"pricing-"+refreshTick}/>}
        {tab==="gpu"&&<GPUHardwarePricingTab key={"gpu-"+refreshTick}/>}
        {/* Keyed like the other two, so Refresh all remounts it and
            ModelPricingHistoryBlock re-runs its build-hash-keyed fetch. The
            cost is that the embed's measured height resets to its 920 default
            on refresh; the proxy re-posts height on load and at 500/1500/3000ms
            (functions/api/pricepertoken-history-proxy.js), so it regrows within
            a few seconds. google-dash never remounts it — it keys no tab. */}
        {tab==="history"&&<PricingHistoryTab key={"history-"+refreshTick}/>}
      </div>
      </DataRefreshContext.Provider>

      {/* Footer */}
      <div style={{marginTop:10,fontSize:10,color:"#9ca3af",textAlign:"center"}}>
        pricepertoken.com · openrouter.ai · getdeploying.com
      </div>

    </div>
  );
}
