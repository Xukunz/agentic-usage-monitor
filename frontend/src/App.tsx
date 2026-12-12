import { useEffect } from "preact/hooks";
import { authRequired } from "./lib/api";
import { pollNodes, route, startClock } from "./lib/store";
import { AuthDialog } from "./components/AuthDialog";
import { Header, MobileTabBar } from "./components/Header";
import { Toaster } from "./components/toast";
import { Overview } from "./pages/Overview";
import { DetailPage } from "./pages/Detail";
import { Sessions } from "./pages/Sessions";
import { Pricing } from "./pages/Pricing";
import { Leaderboard } from "./pages/Leaderboard";

export function App() {
  useEffect(() => {
    startClock();
    const blocked = () => authRequired.peek();
    void pollNodes(blocked);
    const id = window.setInterval(() => void pollNodes(blocked), 15_000);
    const onVisible = () => void pollNodes(blocked);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // 输入密钥后立即补一次心跳
  const auth = authRequired.value;
  useEffect(() => {
    if (!auth) void pollNodes(() => false);
  }, [auth]);

  const r = route.value;
  return (
    <>
      <div class="backdrop" aria-hidden="true" />
      <Header />
      <main class="mx-auto max-w-[1320px] px-4 pb-28 sm:px-6 md:pb-14 lg:px-8">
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
      <Toaster />
      <AuthDialog />
    </>
  );
}
