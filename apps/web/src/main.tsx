import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import "./modern.css";
import "./modern-chat.css";
import "./modern-modals.css";
import "./modern-simple.css";
import "./modern-landing.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
