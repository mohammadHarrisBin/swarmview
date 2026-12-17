import { useEffect, useState } from "react";
import LandingPage from "./pages/LandingPage";
import StagePage from "./pages/StagePage";

function readPath(): string {
  return typeof window === "undefined" ? "/" : window.location.pathname.replace(/\/+$/, "") || "/";
}

export default function App() {
  const [path, setPath] = useState(readPath);

  useEffect(() => {
    const onPop = () => setPath(readPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  if (path === "/stage" || path.startsWith("/stage/")) return <StagePage />;
  return <LandingPage />;
}
