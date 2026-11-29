"""
Jira bridge for the jira-viewer pane. Prints one JSON object per call.

Usage:
    python jira_viewer.py <BASE_URL> <KEY>                     issue summary
    python jira_viewer.py <BASE_URL> <KEY> --dump              non-empty field names
    python jira_viewer.py <BASE_URL> <KEY> options <field>     status|assignee|priority
    python jira_viewer.py <BASE_URL> <KEY> set <field> [value] description|acceptance
                                                             (markdown on stdin),
                                                             status (transition id),
                                                             assignee (accountId or ""),
                                                             priority (id)

Configuration comes from the environment, which the mod fills from the
plugin's options (set when installing it, or later in /plugin):
    JIRA_BASE_URL   the Jira site, e.g. https://your-site.atlassian.net
    JIRA_EMAIL      the account's email
    JIRA_API_TOKEN  an API token of that account
    JIRA_AC_FIELD   optional: the acceptance-criteria field id (customfield_NNNNN)
The token never leaves this process. Writes run as the token's owner.
"""
import base64, json, os, re, sys, urllib.error, urllib.parse, urllib.request

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.stdin.reconfigure(encoding='utf-8', errors='replace')


def out(obj):
    print(json.dumps(obj, ensure_ascii=False))
    sys.exit(0)


def config_for(base_url: str) -> dict:
    base = os.environ.get('JIRA_BASE_URL', '').strip().rstrip('/')
    email = os.environ.get('JIRA_EMAIL', '').strip()
    token = os.environ.get('JIRA_API_TOKEN', '').strip()
    missing = [n for n, v in (('URL base', base), ('email', email), ('token', token)) if not v]
    if missing:
        out({'error': 'Falta configurar el plugin (' + ', '.join(missing) + '): /plugin configure jira-viewer@claude-mods'})
    host = urllib.parse.urlparse(base).netloc
    asked = urllib.parse.urlparse(base_url).netloc
    if asked and asked != host:
        out({'error': f'Este ticket es de {asked}, pero el plugin está configurado para {host}'})
    ac = os.environ.get('JIRA_AC_FIELD', '').strip()
    return {'base_url': base, 'email': email, 'token': token,
            'fields': {'acceptance_criteria': ac} if ac else {}}


def auth_header(cfg: dict) -> str:
    return 'Basic ' + base64.b64encode(f'{cfg["email"]}:{cfg["token"]}'.encode()).decode()


class Jira:
    def __init__(self, base: str, auth: str):
        self.base = base.rstrip('/')
        self.auth = auth

    def call(self, method: str, path: str, body=None):
        data = json.dumps(body).encode('utf-8') if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header('Authorization', self.auth)
        req.add_header('Accept', 'application/json')
        if data is not None:
            req.add_header('Content-Type', 'application/json')
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                raw = r.read().decode('utf-8').strip()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            try:
                p = json.loads(e.read().decode())
                msgs = list(p.get('errorMessages', [])) + [f'{k}: {v}' for k, v in (p.get('errors') or {}).items()]
                msg = '; '.join(msgs) or f'HTTP {e.code}'
            except Exception:
                msg = f'HTTP {e.code}'
            out({'error': msg})
        except urllib.error.URLError as e:
            out({'error': f'Sin conexión con Jira: {e.reason}'})

    def get(self, path):
        return self.call('GET', path)


# --- ADF -> Markdown -------------------------------------------------------

# Node and mark types the Markdown round trip cannot write back as they were.
LOSSY_NODES = {'mediaSingle', 'mediaGroup', 'media', 'mediaInline', 'table', 'mention',
               'panel', 'expand', 'nestedExpand', 'status', 'date', 'taskList',
               'decisionList', 'layoutSection', 'extension', 'bodiedExtension',
               'inlineExtension', 'placeholder'}
LOSSY_MARKS = {'textColor', 'underline', 'strike', 'subsup', 'backgroundColor', 'alignment', 'indentation'}


class Md:
    def __init__(self):
        self.lossy = False

    def run(self, node, depth=0) -> str:
        if node is None:
            return ''
        if isinstance(node, str):
            return node
        if isinstance(node, list):
            return ''.join(self.run(n, depth) for n in node)
        t = node.get('type')
        content = node.get('content', [])
        attrs = node.get('attrs', {}) or {}
        if t in LOSSY_NODES:
            self.lossy = True
        if t == 'text':
            s = node.get('text', '')
            for m in node.get('marks', []) or []:
                mt = m.get('type')
                if mt in LOSSY_MARKS:
                    self.lossy = True
                if mt == 'strong':
                    s = f'**{s}**'
                elif mt == 'em':
                    s = f'*{s}*'
                elif mt == 'code':
                    s = f'`{s}`'
                elif mt == 'link':
                    s = f'[{s}]({m.get("attrs", {}).get("href", "")})'
            return s
        if t == 'hardBreak':
            return '  \n'
        if t == 'paragraph':
            return self.run(content, depth) + '\n\n'
        if t == 'heading':
            return '#' * min(attrs.get('level', 3), 6) + ' ' + self.run(content, depth) + '\n\n'
        if t in ('bulletList', 'orderedList'):
            lines = []
            for i, item in enumerate(content, 1):
                body = re.sub(r'\n{2,}', '\n', self.run(item.get('content', []), depth + 1).strip())
                mark = f'{i}.' if t == 'orderedList' else '-'
                lines.append('  ' * depth + f'{mark} {body}')
            return '\n'.join(lines) + '\n\n'
        if t == 'taskList':
            lines = []
            for item in content:
                done = (item.get('attrs') or {}).get('state') == 'DONE'
                lines.append('  ' * depth + f'- [{"x" if done else " "}] ' + self.run(item.get('content', []), depth + 1).strip())
            return '\n'.join(lines) + '\n\n'
        if t == 'codeBlock':
            return '```\n' + self.run(content, depth) + '\n```\n\n'
        if t == 'blockquote':
            return '\n'.join('> ' + l for l in self.run(content, depth).strip().splitlines()) + '\n\n'
        if t == 'rule':
            return '---\n\n'
        if t == 'mention':
            return attrs.get('text', '@')
        if t == 'emoji':
            return attrs.get('text', attrs.get('shortName', ''))
        if t in ('inlineCard', 'blockCard'):
            url = attrs.get('url', '')
            return f'[{url}]({url})'
        if t == 'status':
            return f'`{attrs.get("text", "")}`'
        if t == 'table':
            rows = []
            for r_i, row in enumerate(content):
                cells = [self.run(c.get('content', []), depth).strip().replace('\n', ' ') for c in row.get('content', [])]
                rows.append('| ' + ' | '.join(cells) + ' |')
                if r_i == 0:
                    rows.append('|' + '---|' * len(cells))
            return '\n'.join(rows) + '\n\n'
        if t in ('mediaSingle', 'mediaGroup', 'media'):
            return '*(imagen adjunta)*\n\n'
        if t not in (None, 'doc', 'listItem', 'taskItem'):
            if t not in LOSSY_NODES and t not in ('paragraph',):
                self.lossy = True
        return self.run(content, depth)


def as_md(value):
    """(markdown, lossy) for a field value."""
    if value is None:
        return '', False
    if isinstance(value, dict) and value.get('type') == 'doc':
        m = Md()
        return m.run(value).strip(), m.lossy
    if isinstance(value, str):
        return value.strip(), False
    return str(value), True


# --- Markdown -> ADF -------------------------------------------------------

INLINE = re.compile(r'(\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\((\S+?)\)|(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*]))')


def inline_nodes(text: str) -> list:
    nodes, pos = [], 0
    for m in INLINE.finditer(text):
        if m.start() > pos:
            nodes.append({'type': 'text', 'text': text[pos:m.start()]})
        if m.group(2) is not None:
            nodes.append({'type': 'text', 'text': m.group(2), 'marks': [{'type': 'strong'}]})
        elif m.group(3) is not None:
            nodes.append({'type': 'text', 'text': m.group(3), 'marks': [{'type': 'code'}]})
        elif m.group(4) is not None:
            nodes.append({'type': 'text', 'text': m.group(4), 'marks': [{'type': 'link', 'attrs': {'href': m.group(5)}}]})
        elif m.group(6) is not None:
            nodes.append({'type': 'text', 'text': m.group(6), 'marks': [{'type': 'em'}]})
        pos = m.end()
    if pos < len(text):
        nodes.append({'type': 'text', 'text': text[pos:]})
    return [n for n in nodes if n.get('text')]


def paragraph(lines: list) -> dict:
    content = []
    for i, line in enumerate(lines):
        if i:
            content.append({'type': 'hardBreak'})
        content.extend(inline_nodes(line.rstrip()))
    return {'type': 'paragraph', 'content': content}


LIST_ITEM = re.compile(r'^(\s*)([-*+]|\d+[.)])\s+(?:\[( |x|X)\]\s+)?(.*)$')


def parse_list(lines: list, i: int, indent: int):
    """Parse list items at `indent` starting at lines[i]; returns (node, next_i)."""
    first = LIST_ITEM.match(lines[i])
    ordered = first.group(2)[0].isdigit()
    node = {'type': 'orderedList' if ordered else 'bulletList', 'content': []}
    while i < len(lines):
        m = LIST_ITEM.match(lines[i])
        if not m or len(m.group(1)) < indent:
            break
        if len(m.group(1)) > indent:
            child, i = parse_list(lines, i, len(m.group(1)))
            if node['content']:
                node['content'][-1]['content'].append(child)
            continue
        if m.group(2)[0].isdigit() != ordered:
            break
        box = m.group(3)
        text = m.group(4)
        if box is not None:
            text = ('☑ ' if box.lower() == 'x' else '☐ ') + text
        node['content'].append({'type': 'listItem', 'content': [paragraph([text])]})
        i += 1
    return node, i


def md_to_adf(md: str) -> dict:
    lines = md.replace('\r\n', '\n').split('\n')
    blocks, i = [], 0
    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1
            continue
        if line.strip().startswith('```'):
            code, i = [], i + 1
            while i < len(lines) and not lines[i].strip().startswith('```'):
                code.append(lines[i])
                i += 1
            i += 1
            blocks.append({'type': 'codeBlock', 'content': [{'type': 'text', 'text': '\n'.join(code)}] if code else []})
            continue
        h = re.match(r'^(#{1,6})\s+(.*)$', line)
        if h:
            blocks.append({'type': 'heading', 'attrs': {'level': len(h.group(1))}, 'content': inline_nodes(h.group(2))})
            i += 1
            continue
        if re.match(r'^\s*(---|\*\*\*)\s*$', line):
            blocks.append({'type': 'rule'})
            i += 1
            continue
        if LIST_ITEM.match(line):
            node, i = parse_list(lines, i, len(LIST_ITEM.match(line).group(1)))
            blocks.append(node)
            continue
        if line.startswith('>'):
            quote = []
            while i < len(lines) and lines[i].startswith('>'):
                quote.append(lines[i].lstrip('>').lstrip())
                i += 1
            blocks.append({'type': 'blockquote', 'content': [paragraph(quote)]})
            continue
        para = []
        while i < len(lines) and lines[i].strip() and not LIST_ITEM.match(lines[i]) \
                and not re.match(r'^(#{1,6}\s|```|>)', lines[i]):
            para.append(lines[i].rstrip().removesuffix('  ').rstrip())
            i += 1
        blocks.append(paragraph(para))
    return {'type': 'doc', 'version': 1, 'content': blocks}


# --- Commands --------------------------------------------------------------

AC_NAMES = ('criterios de aceptación', 'criterios de aceptacion', 'acceptance criteria')
BUG_NAMES = ('pasos para reproducir', 'steps to reproduce', 'instrucciones',
             'instructions', 'resultado esperado', 'expected result',
             'resultado actual', 'actual result', 'comportamiento esperado',
             'comportamiento actual', 'entorno', 'environment')


def ac_field(cfg, f, names):
    by_name = {names.get(fid, fid).strip().lower(): fid for fid in f}
    return cfg.get('fields', {}).get('acceptance_criteria') or next((by_name[n] for n in AC_NAMES if n in by_name), None)


def summary(cfg, jira, key):
    issue = jira.get(f'/rest/api/3/issue/{urllib.parse.quote(key)}?expand=names')
    f = issue.get('fields', {})
    names = issue.get('names', {})
    if '--dump' in sys.argv:
        out({fid: names.get(fid, fid) for fid, v in f.items() if v not in (None, '', [], {})})
    by_name = {names.get(fid, fid).strip().lower(): fid for fid in f}
    ac_id = ac_field(cfg, f, names)
    itype = (f.get('issuetype') or {}).get('name', '')
    is_bug = itype.lower() in ('bug', 'error', 'defecto')
    extra = []
    if is_bug:
        for n in BUG_NAMES:
            fid = by_name.get(n)
            if fid and fid != ac_id:
                md, _ = as_md(f.get(fid))
                if md:
                    extra.append({'label': names.get(fid, n), 'md': md})
    desc, desc_lossy = as_md(f.get('description'))
    ac, ac_lossy = as_md(f.get(ac_id)) if ac_id else ('', False)
    status = f.get('status') or {}
    real_key = issue.get('key', key)
    out({
        'key': real_key,
        'url': f"{jira.base}/browse/{real_key}",
        'summary': f.get('summary', ''),
        'type': itype,
        'isBug': is_bug,
        'status': status.get('name', ''),
        'statusCategory': (status.get('statusCategory') or {}).get('key', ''),
        'assignee': (f.get('assignee') or {}).get('displayName', ''),
        'assigneeId': (f.get('assignee') or {}).get('accountId', ''),
        'priority': (f.get('priority') or {}).get('name', ''),
        'priorityId': (f.get('priority') or {}).get('id', ''),
        'description': desc,
        'acceptance': ac,
        'hasAcceptance': bool(ac_id),
        'lossy': {'description': desc_lossy, 'acceptance': ac_lossy},
        'extra': extra,
    })


def options(jira, key, field):
    k = urllib.parse.quote(key)
    if field == 'status':
        t = jira.get(f'/rest/api/3/issue/{k}/transitions')
        out({'options': [{'value': x['id'], 'label': (x.get('to') or {}).get('name') or x['name']}
                         for x in t.get('transitions', [])]})
    if field == 'assignee':
        users = jira.get(f'/rest/api/3/user/assignable/search?issueKey={k}&maxResults=200')
        opts = [{'value': '', 'label': 'Sin asignar'}]
        opts += sorted(({'value': u['accountId'], 'label': u.get('displayName', u['accountId'])}
                        for u in users if u.get('active', True)), key=lambda o: o['label'].lower())
        out({'options': opts})
    if field == 'priority':
        meta = jira.get(f'/rest/api/3/issue/{k}/editmeta')
        allowed = ((meta.get('fields') or {}).get('priority') or {}).get('allowedValues')
        if allowed is None:
            out({'error': 'La prioridad no se puede editar en este ticket'})
        out({'options': [{'value': p['id'], 'label': p['name']} for p in allowed]})
    out({'error': f'Campo desconocido: {field}'})


def set_field(cfg, jira, key, field, value):
    k = urllib.parse.quote(key)
    if field == 'status':
        jira.call('POST', f'/rest/api/3/issue/{k}/transitions', {'transition': {'id': value}})
        out({'ok': True})
    if field == 'assignee':
        jira.call('PUT', f'/rest/api/3/issue/{k}/assignee', {'accountId': value or None})
        out({'ok': True})
    if field == 'priority':
        jira.call('PUT', f'/rest/api/3/issue/{k}', {'fields': {'priority': {'id': value}}})
        out({'ok': True})
    if field in ('description', 'acceptance'):
        md = sys.stdin.read()
        if field == 'description':
            fid = 'description'
        else:
            issue = jira.get(f'/rest/api/3/issue/{k}?expand=names&fields=*all')
            fid = ac_field(cfg, issue.get('fields', {}), issue.get('names', {}))
            if not fid:
                out({'error': 'Este ticket no tiene campo de criterios de aceptación'})
        doc = md_to_adf(md) if md.strip() else None
        jira.call('PUT', f'/rest/api/3/issue/{k}', {'fields': {fid: doc}})
        out({'ok': True})
    out({'error': f'Campo desconocido: {field}'})


CARD_FIELDS = 'summary,status,issuetype,assignee,priority'


def card(jira, issue: dict) -> dict:
    f = issue.get('fields', {})
    status = f.get('status') or {}
    itype = (f.get('issuetype') or {}).get('name', '')
    return {
        'key': issue.get('key', ''),
        'url': f"{jira.base}/browse/{issue.get('key', '')}",
        'summary': f.get('summary', ''),
        'type': itype,
        'isBug': itype.lower() in ('bug', 'error', 'defecto'),
        'status': status.get('name', ''),
        'statusCategory': (status.get('statusCategory') or {}).get('key', ''),
        'assignee': (f.get('assignee') or {}).get('displayName', ''),
        'priority': (f.get('priority') or {}).get('name', ''),
    }


def jql_cards(jira, jql: str, limit: int) -> list:
    q = urllib.parse.urlencode({'jql': jql, 'fields': CARD_FIELDS, 'maxResults': limit})
    return [card(jira, i) for i in jira.get(f'/rest/api/3/search/jql?{q}').get('issues', [])]


def main():
    args = [a for a in sys.argv[1:] if a != '--dump']
    if len(args) < 2:
        out({'error': 'uso: jira_viewer.py <BASE_URL> <KEY> [options|set] ...'})
    base = args[0]
    cfg = config_for(base)
    jira = Jira(cfg['base_url'], auth_header(cfg))
    # Lists of cards: the last issues I created, or given keys in that order.
    if args[1] == 'recent':
        out({'cards': jql_cards(jira, 'creator = currentUser() ORDER BY created DESC', 5)})
    # A JQL query (on stdin) as cards; Jira's own error text when it is invalid.
    if args[1] == 'jql':
        jql = sys.stdin.read().strip()
        if not jql:
            out({'cards': []})
        out({'cards': jql_cards(jira, jql, 15)})
    if args[1] == 'cards':
        keys = [k for k in (args[2] if len(args) > 2 else '').upper().split(',') if re.fullmatch(r'[A-Z][A-Z0-9_]+-\d+', k)]
        if not keys:
            out({'cards': []})
        found = {c['key']: c for c in jql_cards(jira, f'key in ({",".join(keys)})', len(keys))}
        out({'cards': [found[k] for k in keys if k in found]})
    key = args[1].upper()
    if len(args) >= 4 and args[2] == 'options':
        options(jira, key, args[3])
    if len(args) >= 4 and args[2] == 'set':
        set_field(cfg, jira, key, args[3], args[4] if len(args) > 4 else '')
    summary(cfg, jira, key)


if __name__ == '__main__':
    main()
