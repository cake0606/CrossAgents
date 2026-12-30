// The desktop starts with no hash. Carry a project across one explicit restart only,
// including when the user detoured to Settings → About to start the update.
const key = "crossagents.restart.v1";

function projectRoute(hash: string) {
  if (!/^#\/(s|w|work|runs|git)\/[^/]+/.test(hash)) return "";
  try {
    decodeURIComponent(hash);
    return hash.replace(/^(#\/runs\/[^/]+)\/delete$/, "$1");
  } catch { return ""; }
}

export function restartRoute(raw: string | null, now: number) {
  if (!raw) return "";
  try {
    const saved = JSON.parse(raw);
    if (typeof saved?.route === "string" && typeof saved.time === "number" &&
        now >= saved.time && now - saved.time < 5 * 60_000) return projectRoute(saved.route);
  } catch { /* invalid handoff */ }
  return "";
}

export function startRestartHandoff() {
  try {
    const route = restartRoute(localStorage.getItem(key), Date.now());
    localStorage.removeItem(key);
    if (route && !location.hash) history.replaceState(null, "", route);
  } catch { /* storage unavailable */ }

  let lastProject = projectRoute(location.hash);
  window.addEventListener("hashchange", () => {
    if (!location.hash.startsWith("#/settings")) lastProject = projectRoute(location.hash);
  });
  return async (restart: () => Promise<void>) => {
    try {
      if (lastProject) localStorage.setItem(key, JSON.stringify({ route: lastProject, time: Date.now() }));
    } catch { /* the desktop can still restart */ }
    try {
      await restart();
    } catch (error) {
      try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
      throw error;
    }
  };
}
