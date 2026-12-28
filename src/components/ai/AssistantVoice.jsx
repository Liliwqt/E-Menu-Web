import { useEffect, useRef, useState } from 'react';
import { Mic, Square, Volume2 } from 'lucide-react';

// Recognition is always one utterance into a draft. Even a spoken “yes” needs
// a separate Send gesture. Never pass a transcript to a command handler here.
export default function AssistantVoice({ disabled, onDraft, reply }) {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const speech = window.speechSynthesis;
  const current = useRef(null);
  const [language, setLanguage] = useState('en-PH');
  const [error, setError] = useState('');
  const [active, setActive] = useState('');
  const [voice, setVoice] = useState(null);

  function stop() {
    const session = current.current;
    current.current = null;
    if (session?.abort) session.abort();
    else if (session) speech?.cancel();
  }
  useEffect(() => {
    const update = () => setVoice(speech?.getVoices().find(v => v.localService && /^en\b/i.test(v.lang)));
    update();
    speech?.addEventListener('voiceschanged', update);
    return () => { speech?.removeEventListener('voiceschanged', update); stop(); };
  }, [speech]); // eslint-disable-line react-hooks/exhaustive-deps

  function start(mode) {
    setError('');
    try {
      const listen = mode === 'listen';
      const session = listen ? new Recognition() : new SpeechSynthesisUtterance(reply);
      current.current = session;
      setActive(mode);
      session.onend = () => {
        if (current.current !== session) return;
        current.current = null;
        setActive('');
      };
      session.onerror = () => {
        if (current.current !== session) return;
        session.onend();
        setError(listen ? 'I couldn’t hear you. Check microphone access or type instead.' : 'This device couldn’t read the reply.');
      };
      if (listen) {
        session.lang = language;
        session.continuous = false;
        session.interimResults = false;
        session.onresult = event => {
          if (current.current !== session) return;
          const draft = event.results?.[0]?.[0]?.transcript?.trim();
          stop();
          setActive('');
          if (!draft || draft.length > 2000) setError('Try a shorter message or type instead.');
          else onDraft(draft);
        };
        session.start();
      } else {
        session.voice = voice;
        session.lang = voice.lang;
        speech.speak(session);
      }
    } catch {
      stop();
      setActive('');
      setError('Voice is unavailable. You can still type.');
    }
  }

  return (
    <div className="ai-voice" id="assistant-voice">
      <p role="status">{error || (active === 'listen' ? 'Listening…' : active === 'read' ? 'Reading the reply…' : Recognition
        ? 'Your browser may send audio to its speech service. Avoid private details. Review your draft before sending.'
        : 'Dictation isn’t supported here. You can still type.')}</p>
      {active ? <button className="ai-tool" onClick={() => { stop(); setActive(''); }}><Square size={14} /> Stop</button> : <>
        {Recognition && <>
          <select aria-label="Dictation language" className="ai-tool" value={language} onChange={e => setLanguage(e.target.value)}>
            <option value="en-PH">English</option><option value="fil-PH">Filipino</option><option value="ceb-PH">Cebuano</option>
          </select>
          <button className="ai-tool" disabled={disabled} onClick={() => start('listen')}><Mic size={14} /> Start dictation</button>
        </>}
        {voice && reply && <button className="ai-tool" onClick={() => start('read')}><Volume2 size={14} /> Read reply aloud</button>}
      </>}
    </div>
  );
}
