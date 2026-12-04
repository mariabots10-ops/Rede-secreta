import json, re, time
info = json.loads(re.search(r'READY (.*)', open('/home/claude/e2e/server.log').read()).group(1))
base, PASS = info['base'], info['pass']
ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']
def login(page, user, logs):
    page.on('console', lambda m: logs.append(f'[{user}:{m.type}] {m.text}') if m.type in ('error','warning') else None)
    page.on('pageerror', lambda e: logs.append(f'[{user}:pageerror] {e}'))
    page.goto(base); page.wait_for_selector('#login-form')
    page.fill('#login-username', user); page.fill('#login-password', PASS)
    page.click('#login-form button[type=submit]')
    page.wait_for_selector('#login-form', state='hidden', timeout=15000)
    page.wait_for_selector('.side-link[data-tab="chats"]', state='visible', timeout=15000)
    time.sleep(1)
def open_chat(page):
    page.evaluate("document.querySelector('.side-link[data-tab=\"chats\"]').click()")
    page.wait_for_selector('[data-open-existing-chat]', state='attached', timeout=10000)
    page.evaluate("document.querySelector('[data-open-existing-chat]').click()")
    page.wait_for_selector('#chat-compose-form:not(.hidden)', timeout=10000)
def reload(page):
    page.reload()
    page.wait_for_selector('#login-form', state='hidden', timeout=15000)
    page.wait_for_selector('.side-link[data-tab="chats"]', state='visible', timeout=15000)
    time.sleep(2)
