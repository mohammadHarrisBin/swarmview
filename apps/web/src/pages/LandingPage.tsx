export default function LandingPage() {
  return (
    <main className="min-h-screen grid place-items-center bg-[#05070b] px-6 text-slate-100">
      <div className="max-w-xl text-center">
        <p className="sv-mono text-xs uppercase tracking-[0.3em] text-cyan-300">SwarmView</p>
        <h1 className="mt-4 text-4xl font-semibold tracking-tight sm:text-5xl">Every cursor is a real event.</h1>
        <p className="mt-4 text-slate-400">Landing page polish lands in Stage 10.</p>
        <a
          href="/stage"
          className="mt-8 inline-flex items-center rounded-full bg-cyan-300 px-6 py-3 text-sm font-semibold text-slate-950 transition hover:bg-cyan-200"
        >
          Open the control room →
        </a>
      </div>
    </main>
  );
}
