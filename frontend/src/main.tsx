import { render } from "preact";
import { App } from "./App";
import { BOARD_MODE, BoardApp } from "./pages/Board";
import "./styles.css";

// …/board 为好友免登录观看的只读榜单，其余路径为完整看板
render(BOARD_MODE ? <BoardApp /> : <App />, document.getElementById("app")!);
