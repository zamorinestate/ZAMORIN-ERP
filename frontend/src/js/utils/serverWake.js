// The free server sleeps after 15 quiet minutes and takes a few minutes to start again.
// This keeps it awake while the app is open during café hours, and waits for it when it is asleep.

const HEARTBEAT_MS = 10 * 60 * 1000;
const RETRY_MS = 4000;
// India time. Night is left out so the free monthly hours always last the month.
const FIRST_HOUR = 6;

const apiBase = () => window.ZAMORIN_API_BASE_URL || "/api/v1";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// True when nobody answered, so the request says nothing about the person's sign-in.
export function isServerUnavailable(error) {
  if (!error || error.code === "REQUEST_ABORTED") return false;
  return [502, 503, 504].includes(error.status)
    || ["REQUEST_TIMEOUT", "NETWORK_UNAVAILABLE"].includes(error.code)
    // The host's own "starting" page instead of an answer from the app.
    || (error.code === "INVALID_API_RESPONSE" && !error.status);
}

export function isCafeHours(now = new Date()) {
  return new Date(now.getTime() + 330 * 60 * 1000).getUTCHours() >= FIRST_HOUR;
}

async function pingServer() {
  try {
    const response = await fetch(`${apiBase()}/health`, { cache: "no-store", credentials: "omit" });
    return response.ok && (response.headers.get("content-type") || "").includes("json");
  } catch {
    return false;
  }
}

// Runs the request again each time the server was not there to answer it.
// shouldStop lets a screen give up, for example when the person presses a button.
export async function whenServerAnswers(request, { onWaiting, shouldStop } = {}) {
  for (;;) {
    try {
      const answer = await request();
      if (answer?.error && isServerUnavailable(answer.error)) throw answer.error;
      return answer;
    } catch (error) {
      if (!isServerUnavailable(error) || shouldStop?.()) throw error;
      onWaiting?.();
      do {
        await pause(RETRY_MS);
        if (shouldStop?.()) throw error;
      } while (!(await pingServer()));
    }
  }
}

let heartbeat = null;

export function startServerHeartbeat() {
  if (heartbeat) return;
  const beat = () => {
    if (document.visibilityState === "visible" && isCafeHours()) pingServer();
  };
  heartbeat = setInterval(beat, HEARTBEAT_MS);
  document.addEventListener("visibilitychange", beat);
}
