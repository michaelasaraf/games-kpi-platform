using System;
using System.Collections.Generic;
using Firebase.Analytics;
using UnityEngine;
#if UNITY_IOS && !UNITY_EDITOR
using System.Runtime.InteropServices;
using System.Threading;
#endif

namespace GamesKpi
{
    /// <summary>
    /// Apple Ads (Apple Search Ads) attribution on iOS. After <see cref="Kpi.Init"/>, the wrapper asks
    /// AdServices for an attribution token once per install (iOS 14.3 and later, no ATT prompt needed)
    /// and sends it as the asa_attribution_token event, in 100-character params p00, p01, ...
    /// The KPI build sends the token to Apple's attribution API, which answers with the Apple Ads
    /// campaign, ad group, keyword and ad that brought the player (or attribution false).
    /// Apple only answers for 24 hours after the token is made, so the token is sent on first launch.
    /// The native side is Plugins/iOS/GamesKpiAdServices.mm; it loads AdServices at runtime, so the
    /// Xcode project needs no extra framework.
    /// </summary>
    public static partial class Kpi
    {
        const string AppleAdsDoneKey = "games_kpi_asa_done";
        const string AppleAdsTriesKey = "games_kpi_asa_tries";
        const int AppleAdsMaxTries = 3;
        /// <summary>Token parts per event: 19 parts plus chunk, chunks, len and the 3 envelope params = 25.</summary>
        internal const int AppleAdsPartsPerEvent = 19;

        /// <summary>Set to false before Init to stop the wrapper sending the Apple Ads attribution token.</summary>
        public static bool AutoAppleAdsAttribution { get; set; } = true;

        /// <summary>
        /// Handles the native answer: a token, "unsupported" (iOS before 14.3, or no AdServices),
        /// or "error:..." (try again on a later launch, at most 3 times). Runs on the main thread.
        /// </summary>
        internal static void ReportAppleAdsToken(string answer)
        {
            if (Done(AppleAdsDoneKey)) return;
            if (!_collectionEnabled) return; // try again on a later launch, once consent allows it
            if (string.IsNullOrEmpty(answer) || answer == "unsupported")
            {
                PlayerPrefs.SetString(AppleAdsDoneKey, "1");
                return;
            }
            if (answer.StartsWith("error:", StringComparison.Ordinal))
            {
                int tries;
                int.TryParse(PlayerPrefs.GetString(AppleAdsTriesKey, "0"), out tries);
                tries++;
                PlayerPrefs.SetString(AppleAdsTriesKey, tries.ToString());
                if (tries >= AppleAdsMaxTries) PlayerPrefs.SetString(AppleAdsDoneKey, "1");
                Debug.LogWarning($"[GamesKpi] Apple Ads token unavailable ({tries}/{AppleAdsMaxTries}): {answer.Substring(6)}");
                return;
            }
            SendAppleAdsToken(answer);
            PlayerPrefs.SetString(AppleAdsDoneKey, "1");
        }

        /// <summary>
        /// Sends the token as asa_attribution_token: params p00.. of 100 characters each, joined in name
        /// order. A token over 1900 characters takes several events, told apart by chunk (1-based) of chunks.
        /// </summary>
        internal static void SendAppleAdsToken(string token)
        {
            const int perEvent = AppleAdsPartsPerEvent * MaxStringLength;
            var chunks = (token.Length + perEvent - 1) / perEvent;
            for (var c = 0; c < chunks; c++)
            {
                var chunk = token.Substring(c * perEvent, Math.Min(perEvent, token.Length - c * perEvent));
                var parts = (chunk.Length + MaxStringLength - 1) / MaxStringLength;
                var p = new List<Parameter>(parts + 6);
                p.Add(new Parameter("chunk", (long)(c + 1)));
                p.Add(new Parameter("chunks", (long)chunks));
                p.Add(new Parameter("len", (long)token.Length));
                for (var i = 0; i < parts; i++)
                {
                    var start = i * MaxStringLength;
                    p.Add(new Parameter($"p{i:00}", chunk.Substring(start, Math.Min(MaxStringLength, chunk.Length - start))));
                }
                Log("asa_attribution_token", p);
            }
        }

        static void StartAppleAdsAttribution()
        {
#if UNITY_IOS && !UNITY_EDITOR
            if (!AutoAppleAdsAttribution || Done(AppleAdsDoneKey)) return;
            try
            {
                KpiMainThread.Ensure();
                // AdServices can take a moment to make the token: keep it off the main thread.
                var thread = new Thread(() =>
                {
                    string answer;
                    try { answer = GamesKpi_AdServicesToken(); }
                    catch (Exception e) { answer = "error:" + e.Message; }
                    KpiMainThread.Post(() => ReportAppleAdsToken(answer));
                });
                thread.IsBackground = true;
                thread.Start();
            }
            catch (Exception e)
            {
                Debug.LogWarning($"[GamesKpi] Apple Ads attribution unavailable: {e.Message}");
            }
#endif
        }

#if UNITY_IOS && !UNITY_EDITOR
        /// <summary>From Plugins/iOS/GamesKpiAdServices.mm; returns a malloc'd UTF-8 string that the marshaller frees.</summary>
        [DllImport("__Internal")]
        static extern string GamesKpi_AdServicesToken();
#endif
    }
}
