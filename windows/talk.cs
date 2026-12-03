// The native half of windows\talk.ps1 (the push-to-talk popup). Compiled by Add-Type at start-up with the C# 5
// compiler that ships in every Windows 10/11 (.NET Framework 4.x), so: no string interpolation, no ?. and no =>.
//
// Everything here that runs on a thread of its own (speech recognition, the streaming chat request) only fills
// thread-safe fields and queues; talk.ps1 reads them from a timer on the window's thread. PowerShell script blocks
// must never be called from another thread.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Interop;

namespace KaiTalk
{
    /// A system-wide hotkey (user32 RegisterHotKey) delivered to a WPF window's message loop.
    public class HotKey : IDisposable
    {
        [DllImport("user32.dll", SetLastError = true)] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
        [DllImport("user32.dll", SetLastError = true)] static extern bool UnregisterHotKey(IntPtr hWnd, int id);
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);

        public const uint MOD_ALT = 0x1, MOD_CONTROL = 0x2, MOD_SHIFT = 0x4, MOD_WIN = 0x8, MOD_NOREPEAT = 0x4000;
        const int WM_HOTKEY = 0x0312;
        const int Id = 0x4B41; // "KA"

        IntPtr hwnd = IntPtr.Zero;
        HwndSource source;
        public uint Modifiers { get; private set; }
        public uint Key { get; private set; }
        public event EventHandler Pressed;

        /// Registers it on the window (its handle must exist). False: another app already owns that combination.
        public bool Register(IntPtr window, uint modifiers, uint vk)
        {
            Unregister();
            if (source == null)
            {
                source = HwndSource.FromHwnd(window);
                source.AddHook(WndProc);
            }
            hwnd = window;
            if (!RegisterHotKey(window, Id, modifiers | MOD_NOREPEAT, vk)) return false;
            Modifiers = modifiers;
            Key = vk;
            return true;
        }

        public void Unregister()
        {
            if (hwnd != IntPtr.Zero && Key != 0) UnregisterHotKey(hwnd, Id);
            Key = 0;
        }

        IntPtr WndProc(IntPtr h, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == WM_HOTKEY && wParam.ToInt32() == Id)
            {
                handled = true;
                EventHandler p = Pressed;
                if (p != null) p(this, EventArgs.Empty);
            }
            return IntPtr.Zero;
        }

        /// Is the hotkey's main key still held down? (RegisterHotKey reports the press only, not the release.)
        public bool KeyHeld()
        {
            return Key != 0 && (GetAsyncKeyState((int)Key) & 0x8000) != 0;
        }

        public void Dispose()
        {
            Unregister();
            if (source != null) { source.RemoveHook(WndProc); source = null; }
        }
    }

    /// Offline speech to text with the recognizer built into Windows (System.Speech / SAPI dictation).
    public class Listener : IDisposable
    {
        readonly object gate = new object();
        System.Speech.Recognition.SpeechRecognitionEngine engine;
        readonly StringBuilder heard = new StringBuilder();
        string partial = "";
        long lastHeard;   // DateTime ticks of the last word (final or partial); 0 = nothing yet
        volatile bool listening;
        volatile bool done = true;
        string error = "";
        public string Culture = "";

        /// Names of the installed recognizers ("Microsoft Speech Recognizer 8.0 for Windows (English - US) [en-US]").
        public static string[] Recognizers()
        {
            List<string> names = new List<string>();
            try
            {
                foreach (System.Speech.Recognition.RecognizerInfo r in System.Speech.Recognition.SpeechRecognitionEngine.InstalledRecognizers())
                    names.Add(r.Name + " [" + r.Culture.Name + "]");
            }
            catch (Exception e) { names.Add("error: " + e.Message); }
            return names.ToArray();
        }

        static System.Speech.Recognition.RecognizerInfo Pick()
        {
            System.Collections.ObjectModel.ReadOnlyCollection<System.Speech.Recognition.RecognizerInfo> all = System.Speech.Recognition.SpeechRecognitionEngine.InstalledRecognizers();
            if (all.Count == 0) return null;
            string ui = CultureInfo.CurrentUICulture.Name;
            foreach (System.Speech.Recognition.RecognizerInfo r in all) if (r.Culture.Name == ui) return r;
            string lang = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName;
            foreach (System.Speech.Recognition.RecognizerInfo r in all) if (r.Culture.TwoLetterISOLanguageName == lang) return r;
            foreach (System.Speech.Recognition.RecognizerInfo r in all) if (r.Culture.TwoLetterISOLanguageName == "en") return r;
            return all[0];
        }

        /// Loads the recognizer and dictation grammar (slow the first time, so done once at start-up). "" = ready.
        public string Prepare()
        {
            lock (gate)
            {
                if (engine != null) return "";
                string stage = "finding a recognizer";
                try
                {
                    System.Speech.Recognition.RecognizerInfo info = Pick();
                    if (info == null) return "no speech recognizer is installed";
                    stage = "starting " + info.Culture.Name + " recognizer";
                    System.Speech.Recognition.SpeechRecognitionEngine e = new System.Speech.Recognition.SpeechRecognitionEngine(info);
                    stage = "loading dictation";
                    e.LoadGrammar(new System.Speech.Recognition.DictationGrammar());
                    e.InitialSilenceTimeout = TimeSpan.Zero;   // we decide when to stop
                    e.BabbleTimeout = TimeSpan.Zero;
                    e.EndSilenceTimeout = TimeSpan.FromMilliseconds(500);
                    e.SpeechHypothesized += delegate (object s, System.Speech.Recognition.SpeechHypothesizedEventArgs a)
                    {
                        lock (gate) { partial = a.Result.Text; lastHeard = DateTime.UtcNow.Ticks; }
                    };
                    e.SpeechRecognized += delegate (object s, System.Speech.Recognition.SpeechRecognizedEventArgs a)
                    {
                        lock (gate)
                        {
                            if (a.Result != null && a.Result.Text.Length > 0)
                            {
                                if (heard.Length > 0) heard.Append(' ');
                                heard.Append(a.Result.Text);
                            }
                            partial = "";
                            lastHeard = DateTime.UtcNow.Ticks;
                        }
                    };
                    e.RecognizeCompleted += delegate (object s, System.Speech.Recognition.RecognizeCompletedEventArgs a)
                    {
                        lock (gate)
                        {
                            if (a.Error != null) error = a.Error.Message;
                            if (partial.Length > 0) { if (heard.Length > 0) heard.Append(' '); heard.Append(partial); partial = ""; }
                        }
                        listening = false;
                        done = true;
                    };
                    stage = "opening the microphone";
                    e.SetInputToDefaultAudioDevice();
                    engine = e;
                    Culture = info.Culture.Name;
                    return "";
                }
                catch (Exception ex)
                {
                    engine = null;
                    return stage + ": " + ex.Message;
                }
            }
        }

        /// Dictation of a WAV file (for the self-test, which has no microphone). The text, or "error: ...".
        public static string RecognizeFile(string wav)
        {
            string stage = "finding a recognizer";
            try
            {
                System.Speech.Recognition.RecognizerInfo info = Pick();
                if (info == null) return "error: no speech recognizer is installed";
                stage = "starting the recognizer";
                using (System.Speech.Recognition.SpeechRecognitionEngine e = new System.Speech.Recognition.SpeechRecognitionEngine(info))
                {
                    stage = "loading dictation";
                    e.LoadGrammar(new System.Speech.Recognition.DictationGrammar());
                    stage = "reading the file";
                    e.SetInputToWaveFile(wav);
                    stage = "recognizing";
                    StringBuilder all = new StringBuilder();
                    System.Speech.Recognition.RecognitionResult r;
                    while (true)
                    {
                        // At the end of the file Recognize() returns null or throws "no audio input"; either way, done.
                        try { r = e.Recognize(); } catch (InvalidOperationException) { if (all.Length > 0) break; throw; }
                        if (r == null) break;
                        if (all.Length > 0) all.Append(' ');
                        all.Append(r.Text);
                    }
                    return all.ToString();
                }
            }
            catch (Exception ex) { return "error: " + stage + ": " + ex.Message; }
        }

        /// Starts listening. "" = listening; anything else is why not (no mic, no recognizer).
        public string Start()
        {
            string why = Prepare();
            if (why.Length > 0) return why;
            if (!done)
            {
                // Still finishing the last one: cancel it and give it a moment (cancelling is asynchronous).
                try { engine.RecognizeAsyncCancel(); } catch (Exception) { }
                for (int i = 0; i < 40; i++) { if (done) break; Thread.Sleep(25); }
            }
            lock (gate)
            {
                heard.Length = 0;
                partial = "";
                lastHeard = 0;
                error = "";
                try
                {
                    // Pick up a microphone plugged in (or made default) since the last time.
                    engine.SetInputToDefaultAudioDevice();
                    done = false;
                    listening = true;
                    engine.RecognizeAsync(System.Speech.Recognition.RecognizeMode.Multiple);
                    return "";
                }
                catch (Exception ex)
                {
                    listening = false;
                    done = true;
                    return ex.Message;
                }
            }
        }

        /// Stops listening; what's being said right now is still finished (Done turns true when it is).
        public void Stop()
        {
            lock (gate)
            {
                if (engine == null || done) return;
                try { engine.RecognizeAsyncStop(); } catch (Exception) { done = true; listening = false; }
            }
        }

        /// Stops and throws away what was heard.
        public void Cancel()
        {
            lock (gate)
            {
                heard.Length = 0;
                partial = "";
                if (engine == null || done) return;
                try { engine.RecognizeAsyncCancel(); } catch (Exception) { done = true; listening = false; }
            }
        }

        public bool Listening { get { return listening; } }
        public bool Done { get { return done; } }
        public string Error { get { lock (gate) { return error; } } }

        /// Everything heard so far, including the words still being worked out.
        public string Text
        {
            get
            {
                lock (gate)
                {
                    if (partial.Length == 0) return heard.ToString();
                    return heard.Length == 0 ? partial : heard.ToString() + " " + partial;
                }
            }
        }

        /// Milliseconds since the last word was heard; -1 if nothing has been heard yet.
        public double QuietMs
        {
            get
            {
                long t;
                lock (gate) { t = lastHeard; }
                if (t == 0) return -1;
                return TimeSpan.FromTicks(DateTime.UtcNow.Ticks - t).TotalMilliseconds;
            }
        }

        public void Dispose()
        {
            lock (gate)
            {
                if (engine != null) { try { engine.RecognizeAsyncCancel(); engine.Dispose(); } catch (Exception) { } engine = null; }
            }
        }
    }

    /// POST /api/chat on the engine and read its server-sent events on a thread of its own: the same request the
    /// macOS voice app makes. Each event lands in Events as { name, json }.
    public class Chat
    {
        public readonly ConcurrentQueue<string[]> Events = new ConcurrentQueue<string[]>();
        volatile HttpWebRequest request;
        volatile bool running;
        public bool Running { get { return running; } }

        public void Start(string url, string jsonBody)
        {
            Cancel();
            string[] ignored;
            while (Events.TryDequeue(out ignored)) { }
            running = true;
            Thread t = new Thread(delegate () { Run(url, jsonBody); });
            t.IsBackground = true;
            t.Start();
        }

        void Run(string url, string jsonBody)
        {
            HttpWebRequest req = null;
            try
            {
                req = (HttpWebRequest)WebRequest.Create(url);
                request = req;
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Accept = "text/event-stream";
                req.Proxy = null;
                req.Timeout = 15000;
                req.ReadWriteTimeout = 180000; // the engine sends a ping every 15 s
                req.AllowWriteStreamBuffering = true;
                byte[] body = Encoding.UTF8.GetBytes(jsonBody);
                req.ContentLength = body.Length;
                using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream(), new UTF8Encoding(false)))
                {
                    string evName = "message";
                    StringBuilder data = new StringBuilder();
                    string line;
                    while ((line = reader.ReadLine()) != null)
                    {
                        if (line.Length == 0)
                        {
                            if (data.Length > 0) Events.Enqueue(new string[] { evName, data.ToString() });
                            evName = "message";
                            data.Length = 0;
                        }
                        else if (line.StartsWith("event:")) evName = line.Substring(6).Trim();
                        else if (line.StartsWith("data:"))
                        {
                            if (data.Length > 0) data.Append('\n');
                            data.Append(line.Substring(5).TrimStart());
                        }
                        // ": ping" heartbeats and anything else are ignored
                    }
                    if (data.Length > 0) Events.Enqueue(new string[] { evName, data.ToString() });
                }
            }
            catch (WebException e)
            {
                if (e.Status != WebExceptionStatus.RequestCanceled) Events.Enqueue(new string[] { "failed", Json(e.Message) });
            }
            catch (Exception e)
            {
                Events.Enqueue(new string[] { "failed", Json(e.Message) });
            }
            finally
            {
                request = null;
                running = false;
                Events.Enqueue(new string[] { "closed", "{}" });
            }
        }

        /// Hangs up; the engine stops the turn when the connection closes.
        public void Cancel()
        {
            HttpWebRequest r = request;
            if (r != null) { try { r.Abort(); } catch (Exception) { } }
        }

        static string Json(string s)
        {
            StringBuilder b = new StringBuilder("{\"error\":\"");
            foreach (char c in s ?? "")
            {
                if (c == '"' || c == '\\') { b.Append('\\'); b.Append(c); }
                else if (c < ' ') b.Append(' ');
                else b.Append(c);
            }
            return b.Append("\"}").ToString();
        }
    }

    /// The keyboard: are our hotkey's keys up yet, and pressing Win+H (Windows voice typing) for the text box.
    public static class Keys
    {
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll")] static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
        const uint KEYEVENTF_KEYUP = 0x2;

        static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

        /// Ctrl, Alt, Shift, both Windows keys and the given key are all released.
        public static bool AllUp(uint mainKey)
        {
            int[] keys = new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C, (int)mainKey };
            foreach (int k in keys) { if (k != 0 && Down(k)) return false; }
            return true;
        }

        /// Win+H: Windows' own voice typing, which types what you say into the focused text box.
        public static void VoiceTyping()
        {
            keybd_event(0x5B, 0, 0, UIntPtr.Zero);
            keybd_event(0x48, 0, 0, UIntPtr.Zero);
            keybd_event(0x48, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
            keybd_event(0x5B, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        }
    }

    /// Pulls finished sentences off the front of streamed text, so speech can start before the reply is done.
    public static class Sentences
    {
        public static string[] Take(ref string pending)
        {
            List<string> outList = new List<string>();
            int start = 0;
            for (int i = 0; i < pending.Length; i++)
            {
                char c = pending[i];
                bool end = c == '\n';
                if (c == '.' || c == '!' || c == '?')
                {
                    // the end of a sentence: punctuation followed by a space (not "3.5" or "e.g." mid-word)
                    if (i + 1 < pending.Length && char.IsWhiteSpace(pending[i + 1])) end = true;
                }
                if (end)
                {
                    string s = pending.Substring(start, i + 1 - start).Trim();
                    if (s.Length > 0) outList.Add(s);
                    start = i + 1;
                }
            }
            pending = pending.Substring(start);
            return outList.ToArray();
        }

        /// Markdown and symbols the voice shouldn't read out (**bold**, `code`, links, list bullets).
        public static string ForSpeech(string s)
        {
            if (s == null) return "";
            string t = System.Text.RegularExpressions.Regex.Replace(s, @"\[([^\]]+)\]\([^)]+\)", "$1");
            t = System.Text.RegularExpressions.Regex.Replace(t, @"https?://\S+", "the link");
            t = System.Text.RegularExpressions.Regex.Replace(t, @"[*_`#>]+", "");
            t = System.Text.RegularExpressions.Regex.Replace(t, @"^\s*[-•]\s+", "", System.Text.RegularExpressions.RegexOptions.Multiline);
            return t.Trim();
        }
    }
}
