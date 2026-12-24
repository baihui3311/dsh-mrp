/**
 * KevinUI · 登录界面（单文件组件）
 * - 可替换背景图 + 品牌故事区 + 登录面板
 * - 复用 TextField / Checkbox / Button，自带校验、密码显隐和提交反馈
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { TextField } from "./text-field";
import { Checkbox } from "./checkbox";
import { Button } from "./button";

export type KevinuiLoginValues = {
  account: string;
  password: string;
  remember: boolean;
};

export type KevinuiLoginProps = {
  /** 背景图片地址；不传或加载失败时显示内置的深色网格背景 */
  backgroundImage?: string;
  /** 背景图焦点位置，例如 "center"、"50% 35%" */
  backgroundPosition?: string;
  brandName?: string;
  productName?: string;
  headline?: string;
  description?: string;
  logo?: ReactNode;
  defaultAccount?: string;
  defaultPassword?: string;
  defaultRemember?: boolean;
  onLogin?: (values: KevinuiLoginValues) => void | Promise<void>;
  onForgotPassword?: () => void;
  className?: string;
};

type FieldErrors = { account?: string; password?: string; form?: string };

const ICONS = {
  user: <><circle cx="12" cy="8" r="3.5" /><path d="M5 20c.6-4 3.1-6 7-6s6.4 2 7 6" /></>,
  lock: <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" /></>,
  arrow: <path d="M5 12h14m-5-5 5 5-5 5" />,
  shield: <><path d="M12 3 4.5 6v5.5c0 4.6 2.8 7.8 7.5 9.5 4.7-1.7 7.5-4.9 7.5-9.5V6L12 3Z" /><path d="m8.5 12 2.2 2.2 4.8-5" /></>,
  success: <><circle cx="12" cy="12" r="9" /><path d="m8 12 2.5 2.5L16 9" /></>,
};

function Icon({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

const CSS = `
.klogin { position:relative; isolation:isolate; display:flex; flex-direction:column; width:100%; min-height:640px; height:100%; overflow:hidden; border-radius:var(--aui-radius-lg,10px); background:var(--aui-inverse,rgba(15,23,32,1)); color:var(--aui-on-image,rgba(255,255,255,.96)); font-family:var(--aui-font,"Inter","InterVariable",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif); font-size:13px; line-height:1.5; }
.klogin *,.klogin *::before,.klogin *::after { box-sizing:border-box; }
.klogin__fallback,.klogin__background,.klogin__shade { position:absolute; inset:0; width:100%; height:100%; }
.klogin__fallback { z-index:-4; background-color:var(--aui-inverse,rgba(15,23,32,1)); background-image:linear-gradient(color-mix(in srgb,var(--aui-info,rgba(0,112,214,1)) 12%,transparent) 1px,transparent 1px),linear-gradient(90deg,color-mix(in srgb,var(--aui-info,rgba(0,112,214,1)) 12%,transparent) 1px,transparent 1px),radial-gradient(circle at 24% 70%,color-mix(in srgb,var(--aui-info,rgba(0,112,214,1)) 28%,transparent),transparent 46%); background-size:44px 44px,44px 44px,100% 100%; }
.klogin__background { z-index:-3; object-fit:cover; user-select:none; animation:klogin-enter .7s cubic-bezier(.22,1,.36,1) backwards; }
.klogin__shade { z-index:-2; background:linear-gradient(90deg,rgba(8,13,18,.82) 0%,rgba(8,13,18,.57) 42%,rgba(8,13,18,.35) 68%,rgba(8,13,18,.58) 100%); }
:where(.dark,[data-theme="dark"]) .klogin__shade { background:linear-gradient(90deg,rgba(5,7,10,.88),rgba(5,7,10,.55) 58%,rgba(5,7,10,.74)); }
.klogin__header { display:flex; align-items:center; gap:12px; padding:28px 34px; }
.klogin__brandmark { display:grid; place-items:center; width:34px; height:34px; border:1px solid rgba(255,255,255,.28); border-radius:var(--aui-radius,7px); background:rgba(255,255,255,.1); backdrop-filter:blur(12px); font-size:17px; font-weight:650; letter-spacing:-.04em; }
.klogin__brandname { display:block; font-size:15px; font-weight:600; letter-spacing:-.01em; }
.klogin__brandsub { display:block; color:rgba(255,255,255,.58); font-size:10px; letter-spacing:.14em; text-transform:uppercase; }
.klogin__header-tag { margin-left:auto; display:flex; align-items:center; gap:7px; padding:5px 10px; border:1px solid rgba(255,255,255,.16); border-radius:999px; color:rgba(255,255,255,.72); background:rgba(0,0,0,.1); backdrop-filter:blur(10px); font-size:11px; }
.klogin__layout { flex:1; display:grid; grid-template-columns:minmax(0,1fr) minmax(360px,420px); align-items:center; gap:56px; padding:24px 6.5% 40px; }
.klogin__story { max-width:570px; animation:klogin-rise .48s cubic-bezier(.22,1,.36,1) backwards; }
.klogin__eyebrow { display:flex; align-items:center; gap:9px; margin:0 0 18px; color:rgba(255,255,255,.64); font-size:11px; font-weight:600; letter-spacing:.16em; text-transform:uppercase; }
.klogin__eyebrow::before { content:""; width:24px; height:1px; background:var(--aui-info,rgba(0,112,214,1)); }
.klogin__story h1 { max-width:540px; margin:0; font-size:clamp(32px,4.1vw,54px); line-height:1.12; font-weight:560; letter-spacing:-.045em; }
.klogin__story > p:not(.klogin__eyebrow) { max-width:470px; margin:20px 0 0; color:rgba(255,255,255,.68); font-size:14px; line-height:1.8; }
.klogin__proof { display:flex; gap:26px; margin-top:34px; padding-top:22px; border-top:1px solid rgba(255,255,255,.16); }
.klogin__proof b { display:block; font-size:18px; font-weight:550; font-variant-numeric:tabular-nums; }
.klogin__proof span { color:rgba(255,255,255,.52); font-size:11px; }
.klogin__panel { width:100%; padding:32px; border:1px solid color-mix(in srgb,var(--aui-border,rgba(255,255,255,.14)) 80%,transparent); border-radius:var(--aui-radius-lg,12px); background:color-mix(in srgb,var(--aui-surface,rgba(255,255,255,1)) 95%,transparent); color:var(--aui-ink,rgba(0,0,0,.88)); box-shadow:0 24px 70px -24px rgba(0,0,0,.48); backdrop-filter:blur(22px); animation:klogin-panel .5s .06s cubic-bezier(.22,1,.36,1) backwards; }
:where(.dark,[data-theme="dark"]) .klogin__panel { background:color-mix(in srgb,var(--aui-overlay,rgba(22,22,23,1)) 94%,transparent); border-color:var(--aui-border,rgba(255,255,255,.12)); }
.klogin__panel-head { margin-bottom:24px; }
.klogin__panel-kicker { margin:0 0 7px; color:var(--aui-info,rgba(0,112,214,1)); font-size:11px; font-weight:600; letter-spacing:.1em; }
.klogin__panel h2 { margin:0; font-size:24px; line-height:1.3; font-weight:600; letter-spacing:-.03em; }
.klogin__panel-head > p:last-child { margin:8px 0 0; color:var(--aui-muted,rgba(0,0,0,.48)); font-size:12.5px; }
.klogin__form { display:grid; gap:16px; }
.klogin__field .ui-tf__box { min-height:40px; }
.klogin__field .ui-tf__label { font-size:12.5px; font-weight:500; }
.klogin__options { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:-2px; }
.klogin__remember .ui-chk__label { font-size:12.5px; }
.klogin__forgot { height:auto; min-height:28px; padding:0 3px; color:var(--aui-muted,rgba(0,0,0,.58)); font-size:12px; }
.klogin__forgot:hover { color:var(--aui-ink,rgba(0,0,0,.88)); }
.klogin__submit { width:100%; margin-top:2px; }
.klogin__notice { display:flex; align-items:flex-start; gap:8px; margin:0; padding:9px 11px; border:1px solid color-mix(in srgb,var(--aui-success,rgba(30,138,79,1)) 28%,transparent); border-radius:var(--aui-radius,7px); background:var(--aui-success-soft,rgba(30,138,79,.08)); color:var(--aui-success,rgba(30,138,79,1)); font-size:12px; animation:klogin-rise .25s cubic-bezier(.22,1,.36,1) backwards; }
.klogin__notice svg { flex:none; margin-top:1px; }
.klogin__error { margin:0; padding:9px 11px; border:1px solid color-mix(in srgb,var(--aui-danger,rgba(196,50,10,1)) 28%,transparent); border-radius:var(--aui-radius,7px); background:var(--aui-danger-soft,rgba(196,50,10,.07)); color:var(--aui-danger,rgba(196,50,10,1)); font-size:12px; }
.klogin__security { display:flex; align-items:center; justify-content:center; gap:6px; margin:20px 0 0; color:var(--aui-muted,rgba(0,0,0,.42)); font-size:11px; }
.klogin__footer { display:flex; justify-content:space-between; gap:16px; padding:0 34px 24px; color:rgba(255,255,255,.44); font-size:10.5px; }
@keyframes klogin-enter { from { opacity:0; transform:scale(1.025); } }
@keyframes klogin-rise { from { opacity:0; transform:translateY(10px); } }
@keyframes klogin-panel { from { opacity:0; transform:translateX(16px); } }
@media (max-width:900px) { .klogin__layout { grid-template-columns:minmax(0,1fr) 360px; gap:28px; padding-left:4%; padding-right:4%; } .klogin__proof { gap:18px; } }
@media (max-width:720px) { .klogin { min-height:620px; } .klogin__layout { grid-template-columns:1fr; justify-items:center; padding:20px 22px 30px; } .klogin__story { display:none; } .klogin__panel { max-width:420px; } .klogin__header { padding:22px; } .klogin__footer { padding:0 22px 20px; justify-content:center; text-align:center; } .klogin__footer span:last-child { display:none; } }
@media (max-width:420px) { .klogin__header-tag { display:none; } .klogin__panel { padding:26px 22px; } .klogin__layout { padding-left:14px; padding-right:14px; } }
@media (prefers-reduced-motion:reduce) { .klogin *,.klogin *::before,.klogin *::after { animation-duration:.01ms !important; animation-delay:0ms !important; transition-duration:.01ms !important; } }
`;

export function KevinuiLogin({
  backgroundImage,
  backgroundPosition = "center",
  brandName = "KevinUI",
  productName = "智能制造协同平台",
  headline = "让每一次生产协同，\n都清晰有序。",
  description = "连接订单、计划、车间与设备，以统一的数据底座驱动制造全流程，让管理更简单，让决策更及时。",
  logo,
  defaultAccount = "",
  defaultPassword = "",
  defaultRemember = true,
  onLogin,
  onForgotPassword,
  className,
}: KevinuiLoginProps) {
  const [account, setAccount] = useState(defaultAccount);
  const [password, setPassword] = useState(defaultPassword);
  const [remember, setRemember] = useState(defaultRemember);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [failedBackground, setFailedBackground] = useState<string>();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (loading) return;
    const nextErrors: FieldErrors = {};
    if (!account.trim()) nextErrors.account = "请输入账号";
    if (!password) nextErrors.password = "请输入密码";
    else if (password.length < 6) nextErrors.password = "密码至少需要 6 个字符";
    setErrors(nextErrors);
    setNotice("");
    if (Object.keys(nextErrors).length > 0) return;

    setLoading(true);
    try {
      if (onLogin) await onLogin({ account: account.trim(), password, remember });
      else await new Promise((resolve) => window.setTimeout(resolve, 650));
      if (mounted.current) setNotice(onLogin ? "身份验证通过，正在进入工作台。" : "演示登录成功，可接入真实认证接口。 ");
    } catch (error) {
      if (mounted.current) setErrors({ form: error instanceof Error ? error.message : "登录失败，请检查账号和密码后重试。" });
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  return (
    <section className={["klogin", className].filter(Boolean).join(" ")} aria-label={`${productName}登录界面`}>
      <style href="kevinui-login" precedence="default">{CSS}</style>
      <div className="klogin__fallback" aria-hidden="true" />
      {backgroundImage && failedBackground !== backgroundImage && (
        <img key={backgroundImage} className="klogin__background" src={backgroundImage} alt="" draggable={false} style={{ objectPosition: backgroundPosition }} onError={() => setFailedBackground(backgroundImage)} />
      )}
      <div className="klogin__shade" aria-hidden="true" />

      <header className="klogin__header">
        <span className="klogin__brandmark" aria-hidden="true">{logo ?? "K"}</span>
        <span><b className="klogin__brandname">{brandName}</b><small className="klogin__brandsub">Digital Manufacturing</small></span>
        <span className="klogin__header-tag"><Icon size={13}>{ICONS.shield}</Icon>企业级安全防护</span>
      </header>

      <div className="klogin__layout">
        <div className="klogin__story">
          <p className="klogin__eyebrow">{productName}</p>
          <h1>{headline.split("\n").map((line, index) => <span key={line}>{line}{index === 0 && <br />}</span>)}</h1>
          <p>{description}</p>
          <div className="klogin__proof" aria-label="平台能力">
            <div><b>全链路</b><span>业务数据同源</span></div>
            <div><b>实时化</b><span>生产状态感知</span></div>
            <div><b>可追溯</b><span>关键操作留痕</span></div>
          </div>
        </div>

        <div className="klogin__panel">
          <div className="klogin__panel-head">
            <p className="klogin__panel-kicker">WELCOME BACK</p>
            <h2>欢迎回来</h2>
            <p>登录以继续使用{productName}</p>
          </div>
          <form className="klogin__form" onSubmit={submit} noValidate>
            {errors.form && <p className="klogin__error" role="alert">{errors.form}</p>}
            <TextField
              className="klogin__field"
              label="账号"
              value={account}
              onChange={(event) => { setAccount(event.target.value); setErrors((current) => ({ ...current, account: undefined, form: undefined })); }}
              prefix={<Icon>{ICONS.user}</Icon>}
              placeholder="请输入工号或手机号"
              autoComplete="username"
              clearable
              disabled={loading}
              error={errors.account}
            />
            <TextField
              className="klogin__field"
              label="密码"
              type="password"
              value={password}
              onChange={(event) => { setPassword(event.target.value); setErrors((current) => ({ ...current, password: undefined, form: undefined })); }}
              prefix={<Icon>{ICONS.lock}</Icon>}
              placeholder="请输入登录密码"
              autoComplete="current-password"
              disabled={loading}
              error={errors.password}
            />
            <div className="klogin__options">
              <Checkbox className="klogin__remember" label="记住登录状态" checked={remember} disabled={loading} onChange={(event) => setRemember(event.target.checked)} />
              <Button className="klogin__forgot" variant="ghost" size="sm" onClick={() => { setNotice("演示环境：请联系系统管理员重置密码。"); onForgotPassword?.(); }}>忘记密码？</Button>
            </div>
            {notice && <p className="klogin__notice" role="status"><Icon size={15}>{ICONS.success}</Icon><span>{notice}</span></p>}
            <Button className="klogin__submit" type="submit" size="lg" loading={loading} iconRight={<Icon>{ICONS.arrow}</Icon>}>{loading ? "正在验证…" : "登录"}</Button>
          </form>
          <p className="klogin__security"><Icon size={13}>{ICONS.shield}</Icon>传输全程加密，登录行为安全审计</p>
        </div>
      </div>

      <footer className="klogin__footer"><span>© 2026 {brandName}. All rights reserved.</span><span>稳定 · 安全 · 可信</span></footer>
    </section>
  );
}

export default KevinuiLogin;
