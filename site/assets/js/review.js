// Private review: the same two-step path as "Beyond the public market" on the ShadowBridge B2B Market
// (market/public/assets/selective.js, issue #13): step 1 explains the review, only its primary action continues.
// Requests go to the one shared ShadowBridge OWNER queue, tagged with this site as their source; this site has no
// backend and keeps no copy.
// - Hand-off (config.privateReview.handoff, see reviewHandoff in rules.js): the primary action opens the ShadowBridge
//   review page in a new tab. That page owns the form, consent and the privacy policy, and shows the true open/closed
//   state reported by the ShadowBridge server, so nothing is collected here.
// - Inline form (kept, used only without a hand-off): step 2 is the request form with the Market's fields. While that
//   intake is closed (config.privateReview, see reviewConfig in rules.js) it is a non-collecting preview: its fields are
//   disabled and nothing is sent or stored, exactly as on the Market.
import { reviewConfig, reviewHandoff, withCampaign } from "./rules.js";

export const REVIEW_SOURCE = "entremundos";
export const REVIEW_FIELDS = ["name", "company", "country", "email", "website", "type", "opportunity", "volume", "support", "consent"];
const CAMPAIGN_KEYS = ["utm_source", "utm_medium", "utm_campaign"];

const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const field = (id, label, { type = "text", required = true, max = 160, autocomplete = "", hint = "" } = {}) =>
  `<label for="${id}">${label}${required ? "" : ' <span class="review-optional">(optional)</span>'}<input id="${id}" name="${id.replace("review-", "")}" type="${type}" maxlength="${max}" ${required ? "required" : ""} ${autocomplete ? `autocomplete="${autocomplete}"` : ""} ${hint ? `aria-describedby="${id}-hint"` : ""}></label>${hint ? `<small id="${id}-hint">${hint}</small>` : ""}`;
const area = (id, label, { required = true, max = 1500, hint = "" } = {}) =>
  `<label for="${id}">${label}${required ? "" : ' <span class="review-optional">(optional)</span>'}<textarea id="${id}" name="${id.replace("review-", "")}" rows="4" maxlength="${max}" ${required ? "required" : ""} ${hint ? `aria-describedby="${id}-hint"` : ""}></textarea></label>${hint ? `<small id="${id}-hint">${hint}</small>` : ""}`;

function formStep(intake) {
  const notice = intake ? "" : '<p class="review-closed" role="note"><strong>Requests are not open yet.</strong> The form opens once the privacy notice for this process is approved. This preview sends and stores nothing.</p>';
  const consent = intake
    ? `I have read the <a href="${esc(intake.privacyUrl)}" target="_blank" rel="noopener">Privacy Policy</a> and agree that ShadowBridge may use these details to assess my request.`
    : "I have read the Privacy Policy and agree that ShadowBridge may use these details to assess my request. (Link added when the policy is approved.)";
  return `<div class="review-step" data-step="request"><h2 id="review-dialog-title" tabindex="-1">Request private review</h2>${notice}<form class="review-form" novalidate><fieldset ${intake ? "" : "disabled"}><legend class="visually-hidden">Your request</legend>
   ${field("review-name", "Your name", { autocomplete: "name", max: 100 })}${field("review-company", "Company", { autocomplete: "organization" })}${field("review-country", "Country", { max: 2, autocomplete: "country", hint: "Two-letter code, for example PL or AE." })}${field("review-email", "Business email", { type: "email", autocomplete: "email", max: 254 })}${field("review-website", "Company website", { type: "url", required: false, max: 200, autocomplete: "url" })}
   <fieldset class="review-type"><legend>Type of request</legend><label class="review-choice"><input type="radio" name="type" value="offer" required>I offer</label><label class="review-choice"><input type="radio" name="type" value="seek">I seek</label><label class="review-choice"><input type="radio" name="type" value="partnership">Strategic partnership</label></fieldset>
   ${area("review-opportunity", "Short description of the opportunity", { hint: "No confidential documents or counterparty identifiers." })}${field("review-volume", "Estimated volume or commercial scale", { required: false, max: 120 })}${area("review-support", "What support do you request?", { max: 800 })}
   <label class="review-choice review-consent"><input type="checkbox" name="consent" required>${consent}</label>
   </fieldset><p class="review-error" role="alert" hidden></p><div class="review-actions"><button class="button button-dark" type="submit" ${intake ? "" : "disabled"}>Submit request</button><button class="button button-outline" type="button" data-review="close">Close</button></div></form></div>`;
}

const doneStep = () => `<div class="review-step" data-step="done"><h2 id="review-dialog-title" tabindex="-1">Request received</h2>
  <p>Your request has been received for individual review. We will contact you if there is a suitable fit.</p>
  <div class="review-actions"><button class="button button-dark" type="button" data-review="close">Close</button></div></div>`;

// Campaign tags of the visit (validated tokens only, never personal data) travel with the request for source reporting.
function campaignOfVisit() {
  const params = new URLSearchParams(window.location.search);
  const tags = {};
  for (const key of CAMPAIGN_KEYS) {
    const value = params.get(key);
    if (value && /^[a-z0-9_-]{1,40}$/.test(value)) tags[key] = value;
  }
  return tags;
}

export function reviewPayload(form) {
  const data = new FormData(form);
  const text = (name) => String(data.get(name) ?? "").trim();
  return {
    source: REVIEW_SOURCE,
    name: text("name"), company: text("company"), country: text("country").toUpperCase(), email: text("email"),
    website: text("website"), type: text("type"), opportunity: text("opportunity"), volume: text("volume"),
    support: text("support"), consent: data.get("consent") === "on", campaign: campaignOfVisit(),
  };
}

export function initReview({ config, track }) {
  const dialog = document.querySelector("[data-review-dialog]");
  const openers = [...document.querySelectorAll("[data-review-open]")];
  if (!dialog || !openers.length || typeof dialog.showModal !== "function") return;
  const intake = reviewConfig(config);
  const handoff = reviewHandoff(config);
  const infoStep = dialog.querySelector('[data-step="info"]');
  const request = infoStep.querySelector('[data-review="request"]');
  if (handoff && request) {
    // The primary action becomes a link to the ShadowBridge review page; the inline form stays unused in the code.
    const link = document.createElement("a");
    link.className = request.className;
    if (request.dataset.i18n) link.dataset.i18n = request.dataset.i18n;
    link.dataset.review = "handoff";
    link.href = withCampaign(handoff, config?.campaign);
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = request.textContent;
    const note = infoStep.querySelector("[data-review-handoff-note]");
    if (note) {
      note.hidden = false;
      link.setAttribute("aria-describedby", note.id);
    }
    request.replaceWith(link);
  }
  const info = infoStep.outerHTML;
  let opener = null;
  const show = (step) => {
    dialog.querySelector(".review-step").outerHTML = step === "info" ? info : step === "done" ? doneStep() : formStep(intake);
    dialog.querySelector("#review-dialog-title").focus();
  };
  for (const button of openers) {
    button.addEventListener("click", () => {
      opener = button;
      show("info");
      dialog.showModal();
      dialog.querySelector("#review-dialog-title").focus();
      track("sb-review-open", { placement: button.closest("section[id]")?.id || "page" });
    });
  }
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) { dialog.close(); return; } // backdrop
    const action = event.target.closest("[data-review]")?.dataset.review;
    if (action === "close") dialog.close();
    if (action === "handoff") {
      track("sb-review-form", { intake: "handoff" });
      dialog.close();
    }
    if (action === "request") {
      show("request");
      track("sb-review-form", { intake: intake ? "open" : "closed" });
    }
  });
  dialog.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    if (!intake || !form.reportValidity()) return;
    const error = form.querySelector(".review-error");
    const submit = form.querySelector('button[type="submit"]');
    error.hidden = true;
    submit.disabled = true;
    try {
      const response = await fetch(intake.endpoint, {
        method: "POST", mode: "cors", credentials: "omit", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(reviewPayload(form)),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      show("done");
      track("sb-review-submit", { source: REVIEW_SOURCE });
    } catch (failure) {
      submit.disabled = false;
      error.textContent = "We could not send your request. Please try again later or write to business@entremundos.my.";
      error.hidden = false;
      track("sb-review-error", { reason: /^HTTP \d+$/.test(failure?.message || "") ? failure.message.slice(5) : "network" });
    }
  });
  dialog.addEventListener("close", () => opener?.focus());
}
