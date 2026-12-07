export const overlayCss = `
#pretrans-box,#pretrans-cfg,#pretrans-restore{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#e7eef9;box-sizing:border-box;text-shadow:none}
#pretrans-box *,#pretrans-cfg *{box-sizing:border-box}
#pretrans-box{--pt-bg:.48;position:fixed;left:50%;bottom:max(env(safe-area-inset-bottom,0px),9vh);transform:translateX(-50%);width:min(94vw,1040px);z-index:2147483645;pointer-events:none;font-weight:650;line-height:1.42}
#pretrans-box .t{text-align:center;white-space:pre-wrap;overflow-wrap:anywhere;max-height:48vh;overflow:hidden;text-shadow:0 1px 3px #000}
#pretrans-box .t>div{width:fit-content;max-width:100%;margin:3px auto;padding:3px 12px;border-radius:8px;background:rgba(10,17,29,var(--pt-bg))}
#pretrans-box .z{font-size:1em;color:#fff}#pretrans-box .o{font-size:.62em;font-weight:450;color:#d5dce8}
#pretrans-box .pt-controls{pointer-events:auto;width:fit-content;max-width:100%;margin:10px auto 0;font-size:12px;font-weight:500;line-height:1.5}
#pretrans-box .pt-pill{display:flex;align-items:center;justify-content:center;padding:0 4px;border:1px solid #3a4c65;border-radius:28px;background:#142033;box-shadow:0 3px 12px #0004}
#pretrans-box button,#pretrans-cfg button,#pretrans-restore{appearance:none;cursor:pointer;color:#e7eef9;border:1px solid #42536d;border-radius:10px;background:#22314a;min-height:44px;min-width:44px;padding:8px 12px;font:500 13px/1.4 system-ui}
#pretrans-box .pt-pill button{background:transparent;border:0;border-radius:24px}#pretrans-box .pt-pill [data-a=expand]{display:flex;gap:8px;align-items:center}
#pretrans-box .pt-dot{width:7px;height:7px;border-radius:50%;background:#75d5ae;flex:none}#pretrans-box [data-tone=error] .pt-dot{background:#ff8f9b}#pretrans-box [data-tone=error] .pt-state{color:#ffb1ba}#pretrans-box [data-tone=held] .pt-dot{background:#e9bf77}
#pretrans-box .pt-summary{margin-top:8px;border:1px solid #334660;border-radius:16px;padding:12px;background:#121e30;max-width:560px}
#pretrans-box .pt-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;font-size:12px;color:#a9bad0}#pretrans-box .pt-stats strong{display:block;font-size:16px;color:#e7eef9;font-weight:650}
#pretrans-box .pt-actions{display:flex;justify-content:center;gap:6px;flex-wrap:wrap;margin-top:12px}
#pretrans-box .s{color:#adbed4;font:12px/1.5 system-ui;overflow-wrap:anywhere;margin-top:10px;text-align:left}
#pretrans-box .s.pt-error,#pretrans-cfg .pt-error pre{color:#ffabba}
#pretrans-box[hidden],#pretrans-cfg[hidden],#pretrans-box [hidden],#pretrans-cfg [hidden],#pretrans-restore[hidden]{display:none!important}
#pretrans-cfg{position:fixed;inset:0;z-index:2147483647;pointer-events:auto;font-size:14px;line-height:1.6}
#pretrans-cfg .pt-backdrop{position:absolute;inset:0;background:#03091699}
#pretrans-cfg .pt-drawer{position:absolute;inset:auto 0 0;max-height:88vh;max-height:88dvh;background:#121d2e;border:1px solid #35455e;border-bottom:0;border-radius:22px 22px 0 0;padding:12px max(18px,env(safe-area-inset-right)) max(18px,env(safe-area-inset-bottom));box-shadow:0 -12px 40px #0005;display:flex;flex-direction:column;overflow:hidden}
#pretrans-cfg .pt-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none}#pretrans-cfg h2{font-size:18px;margin:0}#pretrans-cfg h3{font-size:14px;margin:20px 0 8px;color:#d4e5ff}
#pretrans-cfg .pt-tabs{display:flex;gap:4px;overflow:auto;border-bottom:1px solid #34425a;padding:8px 0;flex:none}#pretrans-cfg [role=tab]{white-space:nowrap;background:transparent;border-color:transparent;flex:1;padding:8px}
#pretrans-cfg [aria-selected=true],#pretrans-cfg button[aria-pressed=true]{background:#234878;border-color:#599eff;color:#fff}
#pretrans-cfg .pt-body{overflow:auto;overscroll-behavior:contain;padding-bottom:8px;min-height:0;scrollbar-width:thin}
#pretrans-cfg .pt-field{display:block;margin:18px 0}#pretrans-cfg .pt-field>span{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}#pretrans-cfg output{color:#a1caff;font-variant-numeric:tabular-nums}
#pretrans-cfg input[type=range]{width:100%;min-height:44px;margin:0;accent-color:#70adff}#pretrans-cfg select,#pretrans-cfg input[type=number]{width:100%;min-height:44px;background:#1c2b42;color:#ecf3ff;border:1px solid #475a77;border-radius:8px;padding:9px;font:inherit}
#pretrans-cfg .pt-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}#pretrans-cfg .pt-help{font-size:12px;color:#9fb0c9;margin:8px 0}#pretrans-cfg .pt-warning{color:#f6cb81}#pretrans-cfg .pt-error{color:#ffabba}#pretrans-cfg .pt-danger{border-color:#9b5b69;color:#ffc1ca}#pretrans-cfg .pt-primary{background:#2b62a5;border-color:#70adff}
#pretrans-cfg .pt-card{padding:12px;border:1px solid #334660;border-radius:12px;background:#17243a;margin:10px 0}#pretrans-cfg pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.7 ui-monospace,SFMono-Regular,monospace;color:#cfdbed}
#pretrans-cfg .pt-timing{display:grid;grid-template-columns:1fr 1fr;gap:8px;color:#9fb0c9;font-size:12px}#pretrans-cfg .pt-timing strong{display:block;color:#eaf2ff;font-size:16px;font-weight:650}
#pretrans-cfg textarea{width:100%;min-height:160px;background:#0d1625;color:#e8f0ff;border:1px solid #5d779c;border-radius:8px;padding:10px;font:12px/1.6 ui-monospace,monospace}
#pretrans-restore{position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(70px,calc(env(safe-area-inset-bottom) + 24px));z-index:2147483646;border-radius:24px;background:#142033;box-shadow:0 2px 10px #0005}
#pretrans-box button:focus-visible,#pretrans-cfg :is(button,input,select,textarea):focus-visible,#pretrans-restore:focus-visible{outline:3px solid #84baff;outline-offset:2px}
@media(orientation:landscape) and (min-width:640px){#pretrans-cfg .pt-drawer{inset:0 0 0 auto;width:min(480px,55vw);max-height:100vh;max-height:100dvh;border-radius:18px 0 0 18px;border-bottom:1px solid #35455e;padding-top:max(16px,env(safe-area-inset-top))}}
@media(max-width:420px){#pretrans-box .pt-pill button{font-size:12px;padding:8px}#pretrans-box .pt-summary{max-width:94vw}#pretrans-box .pt-stats{gap:8px}}
@media(prefers-reduced-motion:reduce){#pretrans-box *,#pretrans-cfg *,#pretrans-restore{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
`;
