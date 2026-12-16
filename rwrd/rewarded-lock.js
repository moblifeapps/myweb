/* Rewarded section lock for mlapplications.com - v1 (click-only)
 *
 * Page setup (only on pages that should have a lock):
 *   <head>: the tiny inline check that adds class "rl-locked" to <html>,
 *           the inline critical CSS, rewarded-lock.css and this file (defer).
 *   <body>: wrap the content to lock in  <div class="rl-locked-section">…</div>
 *           and put the lock card right after it (see RL_CARD markup in the page).
 *
 * Rules:
 *   - NO ad request and NO gpt.js load unless the user clicks "Unlock".
 *   - GPT is normally loaded by Sulvo (up.js). We never call page-wide GPT
 *     methods; we only touch our own rewarded slot.
 *   - Primary unit allows video; fallback unit is display-only. Max 2 requests per click.
 */
(function () {
  "use strict";

  // ---------- Settings ----------
  var AD_UNITS = [
    "/423204242/Offerwall_Live_Rewarded_code",   // primary: video allowed
    "/423204242/Offerwall_Rewarded_Fallback"     // fallback: display only
  ];
  var UNLOCK_KEY = "rl_unlock";              // same key the inline <head> check reads
  var UNLOCK_DURATION = 30 * 60 * 1000;      // after a reward, locked sections stay open 30 min (site-wide)
  var GPT_WAIT_MAX = 5000;                   // wait for Sulvo's GPT before loading it ourselves
  var READY_WAIT = 12 * 1000;                // max wait for an ad to become ready
  var AD_WATCHDOG = 35 * 1000;               // shown, but no reward and no close -> assume stuck
  var CLOSE_WATCH_POLL = 300;
  var CLOSE_WATCH_GRACE = 5 * 1000;
  var UNLOCK_ON_FAILURE = true;              // user clicked but no ad could be shown -> unlock anyway

  var root = document.documentElement;
  if (!root.classList.contains("rl-locked")) return; // head check said: no lock on this view

  // ---------- State ----------
  var unitIndex = 0;
  var slot = null;
  var rewardEarned = false;
  var adShowing = false;
  var busy = false;
  var finished = false;
  var listenersAdded = false;
  var readyTimer = null;
  var watchdogTimer = null;
  var closeWatchTimer = null;

  // ---------- Helpers ----------
  function track(name) {
    var unit = unitIndex === 0 ? "primary" : "fallback";
    console.log("[rlock]", name, "(" + unit + ")");
    if (typeof window.gtag === "function") {
      window.gtag("event", "rlock_" + name, { ad_unit: unit });
    }
  }

  function pageKeyValue() {
    var p = (location.pathname || "/").toLowerCase();
    p = p.replace(/^\/+/, "").replace(/\.html?$/, "").replace(/[^a-z0-9_-]/g, "_");
    return (p || "index").slice(0, 40);
  }

  function $(id) { return document.getElementById(id); }

  function setStatus(text) {
    var el = $("rl-status");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function setButton(enabled, label) {
    var btn = $("rl-unlock-btn");
    if (!btn) return;
    btn.disabled = !enabled;
    btn.setAttribute("aria-busy", enabled ? "false" : "true");
    var txt = btn.querySelector(".rl-btn-text");
    if (txt && label) txt.textContent = label;
  }

  function resetButton(statusText) {
    busy = false;
    setButton(true, "Watch a short ad to unlock");
    setStatus(statusText || "");
  }

  function unlock(reason) {
    if (finished) return;
    finished = true;
    track("unlocked_" + reason);
    teardownSlot();
    clearTimeout(readyTimer);
    try {
      localStorage.setItem(UNLOCK_KEY, JSON.stringify({ until: Date.now() + UNLOCK_DURATION }));
    } catch (e) {}
    root.classList.remove("rl-locked");
    root.classList.add("rl-unlocked");
  }

  // ---------- Slot lifecycle ----------
  function teardownSlot() {
    stopCloseWatch();
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
    if (slot && window.googletag && googletag.destroySlots) {
      googletag.destroySlots([slot]);
    }
    slot = null;
    adShowing = false;
  }

  // Current unit failed before the user saw anything: try the next one, or give up.
  function nextUnitOrGiveUp(reason) {
    if (finished) return;
    track("failed_" + reason);
    teardownSlot();
    clearTimeout(readyTimer);
    if (unitIndex < AD_UNITS.length - 1) {
      unitIndex++;
      rewardEarned = false;
      setStatus("Loading another ad…");
      requestAd();
    } else if (UNLOCK_ON_FAILURE) {
      unlock("no_ad");
    } else {
      unitIndex = 0;
      resetButton("No ad is available right now. Please try again later.");
    }
  }

  // ---------- Close detection (backup for a missing rewardedSlotClosed) ----------
  function stopCloseWatch() {
    clearInterval(closeWatchTimer);
    closeWatchTimer = null;
  }

  function startCloseWatch() {
    stopCloseWatch();
    var id = slot && slot.getSlotElementId();
    if (!id) return;
    var started = Date.now();
    var seenVisible = false;
    closeWatchTimer = setInterval(function () {
      if (!adShowing || finished) { stopCloseWatch(); return; }
      var el = $(id);
      var visible = false;
      if (el && el.isConnected && el.offsetWidth > 0 && el.offsetHeight > 0) {
        var cs = window.getComputedStyle(el);
        visible = cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
      }
      if (visible) {
        seenVisible = true;
      } else if (seenVisible) {
        stopCloseWatch();
        handleClosed("dom");
      } else if (Date.now() - started > CLOSE_WATCH_GRACE) {
        stopCloseWatch();
      }
    }, CLOSE_WATCH_POLL);
  }

  function handleClosed(source) {
    if (finished || !adShowing) return;
    stopCloseWatch();
    if (rewardEarned) {
      unlock("reward");
      return;
    }
    track("closed_early_" + source);
    teardownSlot();
    // Primary closed early may be a broken (black) video: the next tap uses the fallback.
    unitIndex = (unitIndex + 1) % AD_UNITS.length;
    rewardEarned = false;
    resetButton("The ad was closed before the end. Tap to try again.");
  }

  function onStuck() {
    watchdogTimer = null;
    if (finished || rewardEarned) return;
    // Shown but frozen: the user did try, so move to the fallback / give up.
    nextUnitOrGiveUp("stuck");
  }

  // ---------- GPT ----------
  function whenGptReady(fn) {
    window.googletag = window.googletag || { cmd: [] };
    var start = Date.now();
    (function check() {
      var ready = window.googletag && googletag.apiReady && googletag.pubadsReady;
      if (ready || Date.now() - start >= GPT_WAIT_MAX) {
        if (!(window.googletag && googletag.apiReady) &&
            !document.querySelector('script[src*="/tag/js/gpt.js"]')) {
          var s = document.createElement("script");
          s.async = true;
          s.src = "https://securepubads.g.doubleclick.net/tag/js/gpt.js";
          s.onerror = function () {   // ad blocker / network: no ad possible at all
            clearTimeout(readyTimer);
            if (UNLOCK_ON_FAILURE) unlock("gpt_blocked");
            else resetButton("Ads could not load. Please disable your ad blocker and try again.");
          };
          document.head.appendChild(s);
        }
        fn();
      } else {
        setTimeout(check, 200);
      }
    })();
  }

  function initialLoadDisabled() {
    try {
      if (typeof googletag.getConfig === "function") return !!googletag.getConfig("disableInitialLoad");
      return googletag.pubads().isInitialLoadDisabled();
    } catch (e) { return false; }
  }

  function addListenersOnce() {
    if (listenersAdded) return;
    listenersAdded = true;
    var pubads = googletag.pubads();

    pubads.addEventListener("rewardedSlotReady", function (evt) {
      if (evt.slot !== slot || finished) return;
      clearTimeout(readyTimer);
      track("ad_ready");
      // The user already opted in by clicking: show it now.
      adShowing = true;
      setStatus("");
      evt.makeRewardedVisible();
      track("ad_shown");
      clearTimeout(watchdogTimer);
      watchdogTimer = setTimeout(onStuck, AD_WATCHDOG);
      startCloseWatch();
    });

    pubads.addEventListener("rewardedSlotGranted", function (evt) {
      if (evt.slot !== slot || finished) return;
      rewardEarned = true;
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
      track("reward_granted");
    });

    pubads.addEventListener("rewardedSlotClosed", function (evt) {
      if (evt.slot !== slot) return;
      handleClosed("event");
    });

    pubads.addEventListener("slotRenderEnded", function (evt) {
      if (evt.slot !== slot || finished) return;
      if (evt.isEmpty) nextUnitOrGiveUp("empty");
    });
  }

  function requestAd() {
    clearTimeout(readyTimer);
    readyTimer = setTimeout(function () { nextUnitOrGiveUp("timeout"); }, READY_WAIT);

    googletag.cmd.push(function () {
      if (finished) return;
      addListenersOnce();

      slot = googletag.defineOutOfPageSlot(AD_UNITS[unitIndex], googletag.enums.OutOfPageFormat.REWARDED);
      if (!slot) {
        // Rewarded not supported on this page/device: nothing to watch, so don't punish the user.
        clearTimeout(readyTimer);
        track("unsupported");
        unlock("unsupported");
        return;
      }

      var pageKey = pageKeyValue();
      if (typeof slot.setConfig === "function") slot.setConfig({ targeting: { page: pageKey } });
      else slot.setTargeting("page", pageKey);

      slot.addService(googletag.pubads());
      if (!googletag.pubadsReady) googletag.enableServices();
      googletag.display(slot);
      if (initialLoadDisabled()) googletag.pubads().refresh([slot]);
      track("requested");
    });
  }

  function onUnlockClick() {
    if (busy || finished) return;
    busy = true;
    rewardEarned = false;
    setButton(false, "Loading ad…");
    setStatus("");
    track("click");
    whenGptReady(requestAd);
  }

  // ---------- Wire up ----------
  function init() {
    var btn = $("rl-unlock-btn");
    if (btn) btn.addEventListener("click", onUnlockClick);
    track("locked_view");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
