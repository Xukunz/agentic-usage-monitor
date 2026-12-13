import { useEffect } from "preact/hooks";
import { loadSession, session } from "./lib/api";
import { pollNodes, route, startClock } from "./lib/store";
import { Header, MobileTabBar } from "./components/Header";
import { LogoMark } from "./components/icons";
import { Login } from "./components/Login";
import { Toaster } from "./components/toast";
import { InitialPasswordBanner } from "./components/UserMenu";
import { Overview } from "./pages/Overview";
import { DetailPage } from "./pages/Detail";
import { Sessions } from "./pages/Sessions";
import { Pricing } from "./pages/Pricing";
import { Leaderboard } from "./pages/Leaderboard";

function Dashboard() {
  useEffect(() => {
    const blocked = () => !session.peek();
    void pollNodes(blocked);
    const id = window.setInterval(() => void pollNodes(blocked), 15_000);
    const onVisible = () => void pollNodes(blocked);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const r = route.value;
  return (
    <>
      <div class="backdrop" aria-hidden="true" />
      <Header />
      <main class="mx-auto max-w-[1320px] px-4 pb-28 sm:px-6 md:pb-14 lg:px-8">
        <InitialPasswordBanner />
        <div key={r.page} class="anim-fade-up">
          {r.page === "overview" && <Overview />}
          {r.page === "detail" && <DetailPage tool={r.tool} />}
          {r.page === "leaderboard" && <Leaderboard />}
          {r.page === "sessions" && <Sessions />}
          {r.page === "pricing" && <Pricing />}
        </div>
        <footer class="mt-12 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-5 text-[12px] text-ink-3">
          <span>刻度 · LLM 用量遥测</span>
          <span>API 等价费用以美元计，未定价记录仅计入 Token；等价估算未计订阅、上下文阶梯与折扣。</span>
        </footer>
      </main>
      <MobileTabBar />
    </>
  );
}

export function App() {
  useEffect(() => {
    startClock();
    void loadSession();
  }, []);

  const user = session.value;
  return (
    <>
      {user === undefined ? (
        <div class="grid min-h-dvh place-items-center" aria-busy="true" aria-label="正在确认登录状态">
          <span class="animate-pulse">
            <LogoMark size={40} />
          </span>
        </div>
      ) : user === null ? (
        <Login />
      ) : (
        <Dashboard key={user.id} />
      )}
      <Toaster />
    </>
  );
}
