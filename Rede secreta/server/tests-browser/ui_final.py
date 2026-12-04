from common import *
from playwright.sync_api import sync_playwright
logs, results = [], []
def ok(name, cond, extra=''):
    results.append((name, bool(cond))); print(('PASS ' if cond else 'FAIL ') + name + (f'  [{extra}]' if extra and not cond else ''))
def click(pg, sel): pg.evaluate(f"document.querySelector('{sel}').click()")
def err(pg): return pg.inner_text('#chat-error').strip()
def states(pg):
    return pg.evaluate("""async()=>{const id=document.querySelector('[data-open-existing-chat].active')?.dataset.openExistingChat;
      const r=await fetch(location.origin+'/api/chats/'+id+'/messages',{credentials:'include'});const j=await r.json();
      return j.messages.flatMap(m=>m.attachment_states||[])}""")
def wait_for(pg, js, t=8):
    end = time.time()+t
    while time.time()<end:
        if pg.evaluate(js): return True
        time.sleep(.3)
    return False
with sync_playwright() as p:
    b = p.chromium.launch(args=ARGS)
    dev = p.devices['Pixel 7']
    mk = lambda: b.new_context(**dev, permissions=['microphone']).new_page()
    A, B = mk(), mk()
    print('UA:', A.evaluate('navigator.userAgent')[:80])
    login(A, 'ana_e2e', logs); open_chat(A); time.sleep(4)
    login(B, 'bruno_e2e', logs); open_chat(B); time.sleep(5); time.sleep(3)
    open_chat(A); time.sleep(3)
    ok('E2EE ativa sem qualquer clique', wait_for(A, "fetch('/api/chats',{credentials:'include'}).then(r=>r.json()).then(j=>{window.__en=j.chats[0].e2ee_enabled});window.__en===true", 10))
    for pg in (A, B):
        click(pg, '.side-link[data-tab="contacts"]'); time.sleep(1); open_chat(pg); time.sleep(2)
    # erros de microfone
    for name, msg in (('NotAllowedError','negado'),('NotFoundError','nenhum microfone'),('NotReadableError','outra aplicação')):
        A.evaluate(f"() => {{ window.__gum ||= navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('x'), {{name:'{name}'}})); }}")
        click(A, '#chat-audio-button'); time.sleep(.5)
        ok(f'erro {name}: mensagem clara', msg in err(A), err(A))
        ok(f'erro {name}: botão volta a ficar utilizável', not A.is_disabled('#chat-audio-button'))
    A.evaluate("() => { navigator.mediaDevices.getUserMedia = window.__gum; }")
    A.evaluate("() => { window.__MR = window.MediaRecorder; delete window.MediaRecorder; }")
    click(A, '#chat-audio-button'); time.sleep(.5)
    ok('navegador sem MediaRecorder: mensagem clara', 'não suporta' in err(A), err(A))
    A.evaluate("() => { window.MediaRecorder = window.__MR; }")
    # gravação real (microfone simulado)
    A.click('#chat-audio-button'); time.sleep(2.5)
    ok('a gravar com cronómetro', 'A gravar áudio' in A.inner_text('#chat-audio-status') and ':' in A.inner_text('#chat-audio-status'), A.inner_text('#chat-audio-status'))
    ok('botão Gravar desativado durante gravação', A.is_disabled('#chat-audio-button'))
    A.click('#chat-audio-stop'); wait_for(A, "!document.querySelector('#chat-audio-preview').classList.contains('hidden')")
    ok('pré-visualização disponível', A.is_visible('#chat-audio-preview'))
    ok('pré-visualização reproduz', A.evaluate("(()=>{const a=document.querySelector('#chat-audio-preview');return a.duration>0})()"))
    # falha de envio -> mensagem falhada -> reenviar
    A.route('**/api/chats/*/messages', lambda r: r.abort() if r.request.method == 'POST' else r.continue_())
    A.click('#chat-compose-form button[type=submit]'); time.sleep(3)
    ok('falha de envio: mensagem marcada para reenviar', wait_for(A, "!!document.querySelector('[data-chat-retry]')", 10), err(A))
    A.unroute('**/api/chats/*/messages')
    A.evaluate("document.querySelector('[data-chat-retry]').click()")
    ok('reenvio entrega o áudio ao destinatário', wait_for(B, "document.querySelectorAll('[data-audio-load]').length===1", 10))
    ok('remetente tem leitor de áudio', A.evaluate("document.querySelectorAll('#chat-messages audio').length")==1)
    cap = lambda pg: pg.evaluate("document.querySelector('.chat-audio-expiry')?.textContent||''")
    ok('remetente: legenda "Por ouvir" (contagem parada)', 'Por ouvir' in cap(A), cap(A))
    ok('destinatário: legenda de 24h após reproduzir', '24 h depois' in cap(B), cap(B))
    st = states(B); ok('servidor: sem first_played_at antes de ouvir', len(st)==1 and st[0]['first_played_at'] is None and st[0]['expires_at'] is None, st)
    # destinatário carrega e reproduz
    B.click('[data-audio-load]')
    ok('destinatário: leitor aparece com duração', wait_for(B, "(()=>{const a=document.querySelector('#chat-messages audio');return a&&a.duration>0})()"))
    ok('contagem iniciada ao reproduzir', wait_for(B, "!!document.querySelector('.chat-audio-expiry')?.textContent.startsWith('Reproduzido')", 8), cap(B))
    st = states(B); ok('servidor: first_played_at e expires_at definidos', st and st[0]['first_played_at'] and st[0]['expires_at'], st)
    ok('remetente atualizado em tempo real', wait_for(A, "!!document.querySelector('.chat-audio-expiry')?.textContent.startsWith('Reproduzido')", 8), cap(A))
    # pausa / retoma / volta a ouvir
    B.evaluate("document.querySelector('#chat-messages audio').pause()")
    ok('pausa funciona', B.evaluate("document.querySelector('#chat-messages audio').paused"))
    B.evaluate("(()=>{const a=document.querySelector('#chat-messages audio');a.currentTime=0;return a.play()})()"); time.sleep(.8)
    ok('retoma/reproduz de novo', B.evaluate("!document.querySelector('#chat-messages audio').paused || document.querySelector('#chat-messages audio').ended"))
    st2 = states(B); ok('segundo play não reinicia a contagem', st2[0]['expires_at']==st[0]['expires_at'], (st, st2))
    B.screenshot(path='final_B.png'); A.screenshot(path='final_A.png')
    bad = [l for l in logs if 'pageerror' in l]
    ok('sem erros JavaScript não tratados', not bad, bad)
    print('\nOK %d/%d' % (sum(r[1] for r in results), len(results)))
    b.close()
