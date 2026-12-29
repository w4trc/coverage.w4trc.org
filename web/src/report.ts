import L from "leaflet";
import {
  ANTENNA_LABELS,
  ANTENNA_TYPES,
  CONTEXT_LABELS,
  LOCATION_CONTEXTS,
  QUALITY,
  RADIO_LABELS,
  RADIO_TYPES,
} from "../../src/shared/constants";
import { ApiError, sendJson, type AppConfig, type Repeater } from "./api";
import { $, h, isNarrow, storageGet, storageSet } from "./dom";

declare global {
  interface Window {
    turnstile?: {
      render(el: HTMLElement, opts: Record<string, unknown>): string;
      reset(id?: string): void;
      remove(id?: string): void;
    };
  }
}

type Deps = {
  map: L.Map;
  config: AppConfig;
  repeater: () => Repeater | null;
  /** False while another repeater is loading, when a report could go to the wrong one. */
  ready: () => boolean;
  /** Switch the side panel. */
  show: (view: "main" | "report" | "thanks") => void;
  /** Bring the map into view on a phone, where it sits above the panel. */
  showMap: () => void;
};

const PREFS_KEY = "coverage.setup.v1";
const CALLSIGN_KEY = "coverage.callsign.v1";
const EARTH_RADIUS_MI = 3958.8;

function miles(a: L.LatLng, lat: number, lon: number): number {
  return (a.distanceTo(L.latLng(lat, lon)) / 6371000) * EARTH_RADIUS_MI;
}

let turnstileLoading: Promise<void> | null = null;
function loadTurnstile(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  turnstileLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      turnstileLoading = null;
      reject(new Error("Turnstile failed to load"));
    };
    document.head.append(s);
  });
  return turnstileLoading;
}

export function initReportFlow({ map, config, repeater, ready, show, showMap }: Deps) {
  const form = $<HTMLFormElement>("view-report");
  const locStatus = $("loc-status");
  const submit = $<HTMLButtonElement>("report-submit");
  const errorBox = $("report-error");
  const comment = $<HTMLTextAreaElement>("report-comment");
  const callsign = $<HTMLInputElement>("report-callsign");
  callsign.value = storageGet(CALLSIGN_KEY) ?? "";
  const hint = $("map-hint");
  const tsBox = $("turnstile-box");

  let active = false;
  let pin: L.Marker | null = null;
  let pinAt: L.LatLng | null = null; // where the pin last stood within range
  let token: string | null = null;
  let widgetId: string | null = null;
  let sending = false;
  // Goes up when a pin is placed by hand, so a location that arrives later cannot move it.
  let locateId = 0;

  // --- Build the choice controls ---
  const qualityBox = $("quality-choices");
  for (const q of QUALITY) {
    qualityBox.append(
      h(
        "label",
        { class: "choice" },
        h("input", { type: "radio", name: "quality", value: q.value }),
        h("span", { class: `badge sw-${q.key}`, "aria-hidden": "true" }, q.letter),
        h("span", {}, h("b", {}, q.label), h("small", {}, q.desc)),
      ),
    );
  }

  let saved: Record<string, string> = {};
  try {
    saved = JSON.parse(storageGet(PREFS_KEY) ?? "{}") as Record<string, string>;
  } catch {
    saved = {};
  }
  function chips(boxId: string, name: string, values: readonly string[], labels: Record<string, string>, fallback: string) {
    const box = $(boxId);
    const initial = values.includes(saved[name] ?? "") ? saved[name] : fallback;
    for (const v of values) {
      box.append(
        h("label", { class: "chip" }, h("input", { type: "radio", name, value: v, checked: v === initial }), labels[v] ?? v),
      );
    }
  }
  chips("radio-chips", "radio_type", RADIO_TYPES, RADIO_LABELS, "handheld");
  chips("antenna-chips", "antenna_type", ANTENNA_TYPES, ANTENNA_LABELS, "stock");
  chips("context-chips", "location_context", LOCATION_CONTEXTS, CONTEXT_LABELS, "outdoors");

  const picked = (name: string) => form.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value ?? null;

  function refresh() {
    submit.disabled = sending || !ready() || !pin || picked("quality") === null || !token;
    const missing = [
      pin ? null : "your location",
      picked("quality") === null ? "a signal level" : null,
      token ? null : "the verification check",
    ].filter((m) => m !== null);
    const text = sending || !missing.length ? "" : `Still needed: ${missing.join(", ")}.`;
    if ($("report-missing").textContent !== text) $("report-missing").textContent = text;
    submit.textContent = sending ? "Sending…" : "Send report";
  }
  form.addEventListener("change", refresh);

  function fail(message: string) {
    errorBox.textContent = message;
    errorBox.hidden = false;
  }

  // --- Location ---
  function setPin(latlng: L.LatLng, source: "gps" | "map") {
    const rep = repeater();
    if (rep && miles(latlng, rep.lat, rep.lon) > config.max_distance_mi) {
      locStatus.textContent = `That spot is more than ${config.max_distance_mi} miles from the repeater. ${pin ? "Your pin has not moved." : "Tap the map closer in."}`;
      if (pin && pinAt) pin.setLatLng(pinAt); // undo a drag
      return;
    }
    if (source === "map") locateId++;
    pinAt = latlng;
    if (!pin) {
      pin = L.marker(latlng, {
        draggable: true,
        keyboard: true,
        title: "Your report location. Drag to adjust.",
        icon: L.divIcon({ className: "", html: '<div class="pin-marker"></div>', iconSize: [26, 26], iconAnchor: [13, 30] }),
        zIndexOffset: 1000,
      }).addTo(map);
      pin.on("dragstart", () => locateId++);
      pin.on("dragend", () => pin && setPin(pin.getLatLng(), "map"));
    } else {
      pin.setLatLng(latlng);
    }
    hint.hidden = true;
    locStatus.textContent =
      source === "gps"
        ? "Location found. Drag the pin if it is not quite right."
        : "Pin placed. Tap or drag to adjust.";
    if (source === "gps") map.setView(latlng, Math.max(map.getZoom(), 13));
    refresh();
  }

  function locate() {
    if (!("geolocation" in navigator)) {
      locStatus.textContent = "This device cannot share a location. Tap the map to place the pin.";
      hint.hidden = false;
      return;
    }
    locStatus.textContent = "Finding your location…";
    const mine = ++locateId;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (active && mine === locateId) setPin(L.latLng(pos.coords.latitude, pos.coords.longitude), "gps");
      },
      () => {
        if (!active || mine !== locateId) return;
        if (pin) {
          locStatus.textContent = "Could not get your location. Your pin has not moved.";
          return;
        }
        locStatus.textContent = "Could not get your location. Tap the map to place the pin.";
        hint.hidden = false;
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }
  $("loc-gps").addEventListener("click", locate);
  $("loc-center").addEventListener("click", () => setPin(map.getCenter(), "map"));

  map.on("click", (e) => {
    if (active) setPin(e.latlng, "map");
  });

  // --- Turnstile ---
  async function mountTurnstile() {
    token = null;
    try {
      await loadTurnstile();
    } catch {
      fail("The verification check could not load. Turn off content blockers for this page and try again.");
      return;
    }
    if (!window.turnstile || !active) return;
    if (widgetId) {
      window.turnstile.reset(widgetId);
      return;
    }
    widgetId = window.turnstile.render(tsBox, {
      sitekey: config.turnstile_site_key,
      size: "flexible",
      callback: (t: string) => {
        token = t;
        refresh();
      },
      "expired-callback": () => {
        token = null;
        refresh();
      },
      "error-callback": () => {
        token = null;
        refresh();
      },
    });
  }

  // --- Open / close ---
  function open() {
    if (!repeater()) return;
    active = true;
    document.body.classList.add("reporting");
    errorBox.hidden = true;
    show("report");
    $("report-title").focus({ preventScroll: true });
    // The form replaces a longer panel, so bring its top into view.
    if (isNarrow() || form.getBoundingClientRect().top < 0) form.scrollIntoView({ behavior: "smooth", block: "start" });
    if (!pin) locate();
    void mountTurnstile();
    refresh();
  }

  function close(view: "main" | "thanks" = "main") {
    active = false;
    locateId++;
    document.body.classList.remove("reporting");
    hint.hidden = true;
    if (pin) {
      pin.remove();
      pin = null;
    }
    show(view);
  }

  $("btn-report").addEventListener("click", open);
  $("fab-report").addEventListener("click", open);
  function backToMap() {
    $("btn-report").focus({ preventScroll: true });
    showMap();
  }
  $("report-cancel").addEventListener("click", () => {
    close();
    backToMap();
  });
  $("thanks-done").addEventListener("click", () => {
    show("main");
    backToMap();
  });
  $("thanks-again").addEventListener("click", open);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const rep = repeater();
    const quality = picked("quality");
    if (!rep || !ready() || !pin || quality === null || !token || sending) return;

    const setup = {
      radio_type: picked("radio_type") ?? "handheld",
      antenna_type: picked("antenna_type") ?? "stock",
      location_context: picked("location_context") ?? "outdoors",
    };
    storageSet(PREFS_KEY, JSON.stringify(setup));
    const call = callsign.value.trim().toUpperCase();
    storageSet(CALLSIGN_KEY, call);

    sending = true;
    errorBox.hidden = true;
    refresh();
    const { lat, lng } = pin.getLatLng();
    try {
      await sendJson("POST", `/api/repeaters/${encodeURIComponent(rep.id)}/reports`, {
        lat,
        lon: lng,
        quality: Number(quality),
        ...setup,
        comment: comment.value,
        callsign: call,
        turnstile_token: token,
      });
      comment.value = "";
      form.querySelectorAll<HTMLInputElement>('input[name="quality"]').forEach((i) => (i.checked = false));
      close("thanks");
      $("thanks-title").focus();
    } catch (err) {
      fail(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    } finally {
      // A Turnstile token works once, so always get a fresh one.
      token = null;
      if (widgetId && window.turnstile) window.turnstile.reset(widgetId);
      sending = false;
      refresh();
    }
  });

  return { isActive: () => active, refresh };
}
