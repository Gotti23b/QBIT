(() => {
  "use strict";

  const projectToken = "phc_tCdpTPExjymNYdHqgScVNPpsGYznUTqJc4RiPeebmVqC";
  const apiHost = "https://us.i.posthog.com";

  // PostHog's browser bootstrap queues calls until its SDK has loaded.
  (function (t, e) {
    var o, n, p, r;
    e.__SV || (window.posthog && window.posthog.__loaded) || (
      window.posthog = e,
      e._i = [],
      e.init = function (i, s, a) {
        function g(t, e) {
          var o = e.split(".");
          2 === o.length && (t = t[o[0]], e = o[1]);
          t[e] = function () { t.push([e].concat(Array.prototype.slice.call(arguments, 0))); };
        }
        p || (
          (p = t.createElement("script")).type = "text/javascript",
          p.crossOrigin = "anonymous",
          p.async = !0,
          p.src = s.api_host.replace(".i.posthog.com", "-assets.i.posthog.com") + "/static/array.js",
          p.onerror = function () { p = null; },
          (r = t.getElementsByTagName("script")[0]).parentNode.insertBefore(p, r)
        );
        var u = e;
        void 0 !== a ? u = e[a] = [] : a = "posthog";
        u.people = u.people || [];
        Object.defineProperty(u, "toString", {
          configurable: !0, enumerable: !0, writable: !0,
          value: function (t) { var e = "posthog"; return "posthog" !== a && (e += "." + a), t || (e += " (stub)"), e; }
        });
        Object.defineProperty(u.people, "toString", {
          configurable: !0, enumerable: !0, writable: !0,
          value: function () { return u.toString(1) + ".people (stub)"; }
        });
        o = "init capture identify reset captureException register register_once register_for_session unregister unregister_for_session getFeatureFlag getFeatureFlagResult isFeatureEnabled reloadFeatureFlags on onFeatureFlags onSessionId opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing get_distinct_id get_session_id get_property set_config".split(" ");
        for (n = 0; n < o.length; n++) g(u, o[n]);
        e._i.push([i, s, a]);
      },
      e.__SV = 1
    );
  })(document, window.posthog || []);

  if (!projectToken) {
    if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
      console.error("QBIT PostHog project token is not configured; analytics events would be missed.");
    }
    return;
  }

  window.posthog.init(projectToken, {
    api_host: apiHost,
    defaults: "2026-08-30",
    autocapture: true,
    capture_pageview: "history_change",
    capture_pageleave: "if_capture_pageview",
    capture_performance: { web_vitals: true },
    person_profiles: "identified_only",
    disable_session_recording: true
  });

  const featureByTab = {
    chatView: "chat",
    workspaceView: "workspace",
    cloudView: "connected_devices",
    connectorView: "ai_connector",
    spotifyView: "spotify",
    browserView: "qbit_browser",
    sandboxView: "ai_sandbox",
    mascotSettingsView: "mascot",
    adminView: "administration"
  };

  const featureByPrefix = [
    [/^(?:ws)/, "workspace"],
    [/^(?:spotify)/, "spotify"],
    [/^(?:pet)/, "mascot"],
    [/^(?:cloud|remote)/, "connected_devices"],
    [/^(?:connector|aiAllow)/, "ai_connector"],
    [/^(?:browser)/, "qbit_browser"],
    [/^(?:sandbox)/, "ai_sandbox"],
    [/^(?:auth|verification|continueGuest|logout)/, "account"],
    [/^(?:category|command|response|presetCommands)/, "administration"],
    [/^(?:loginDownload)/, "downloads"],
    [/^(?:sendForm|chatInput|clearChat|newChat|mobileNewChat)/, "chat"]
  ];

  function platform() {
    if (window.qbitPC && window.qbitPC.isDesktop) return "windows";
    try {
      const nativePlatform = window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform();
      if (nativePlatform) return nativePlatform;
    } catch (_) {}
    return "web";
  }

  function featureFor(element) {
    const id = String(element && element.id || "");
    for (const [pattern, feature] of featureByPrefix) {
      if (pattern.test(id)) return feature;
    }
    const section = element && element.closest && element.closest("section[id]");
    if (section && featureByTab[section.id]) return featureByTab[section.id];
    return "navigation";
  }

  function capture(name, properties) {
    if (!window.posthog || typeof window.posthog.capture !== "function") return;
    window.posthog.capture(name, Object.assign({
      app: "qbit",
      platform: platform(),
      app_version: window.QBIT_VERSION || "unknown"
    }, properties || {}));
  }

  window.qbitAnalytics = {
    captureFeature(feature, action) {
      capture("qbit_feature_used", {
        feature: String(feature || "other"),
        action: String(action || "used")
      });
    },
    identify(userId, properties) {
      if (userId && window.posthog && typeof window.posthog.identify === "function") {
        window.posthog.identify(String(userId), Object.assign({
          qbit_user_type: "registered",
          qbit_is_owner: false
        }, properties || {}));
      }
    },
    reset() {
      if (window.posthog && typeof window.posthog.reset === "function") window.posthog.reset();
    }
  };

  document.addEventListener("click", event => {
    const nav = event.target && event.target.closest && event.target.closest("[data-tab]");
    if (nav) {
      const feature = featureByTab[nav.dataset.tab] || "navigation";
      capture("qbit_feature_viewed", { feature });
      return;
    }

    const element = event.target && event.target.closest && event.target.closest("button,a,[role='button']");
    if (!element || element.disabled || element.type === "submit") return;
    if (element.closest("form")) return;
    const feature = featureFor(element);
    const action = element.id || (element.hasAttribute("data-browser-url") ? "browser_shortcut" : "click");
    capture("qbit_feature_used", { feature, action: String(action).slice(0, 80) });
  }, true);

  document.addEventListener("submit", event => {
    const form = event.target;
    if (!form || form.tagName !== "FORM") return;
    const feature = featureFor(form);
    capture("qbit_feature_used", {
      feature,
      action: String(form.id || "form_submit").slice(0, 80)
    });
  }, true);

  window.addEventListener("error", event => {
    capture("qbit_client_error", {
      source: "window",
      error_type: String(event.error && event.error.name || "Error").slice(0, 60)
    });
  });

  window.addEventListener("unhandledrejection", event => {
    capture("qbit_client_error", {
      source: "promise",
      error_type: String(event.reason && event.reason.name || "UnhandledRejection").slice(0, 60)
    });
  });
})();