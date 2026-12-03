#!/usr/bin/env python3
"""Confirm one prepared report only after reading its native Captain final message.

This is a bounded independent procedure, not a new scheduler. It uses the same
trusted machine credential as the controller. The transcript proves persistence
in Captain, not a screen view, push notification, or that the owner read it.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unicodedata
from urllib.parse import quote
import xml.etree.ElementTree as ET

CAPTAIN = '01a1adcb-8c9a-7870-8cea-d225f8e37d8b'
ROLLOUT = Path('/Users/sebastian/.codex/sessions/2026/11/05/rollout-2026-11-05T17-19-20-01a1adcb-8c9a-7870-8cea-d225f8e37d8b.jsonl')
CLIENT = Path('/Users/sebastian/.local/share/jobhackai/dashboard-tools/scripts/dashboard-client.mjs')
NODE = '/opt/homebrew/bin/node'
TERMINAL = {'completed', 'finished_with_blocks'}
# ECMAScript String.trim, rather than Python's wider set of strip characters.
JS_SPACE = '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'


class ObservationError(ValueError):
    pass


def normalize_report(text):
    if not isinstance(text, str):
        raise ObservationError('Report text is not a string')
    return unicodedata.normalize('NFC', text.replace('\r\n', '\n').replace('\r', '\n')).strip(JS_SPACE)


def digest(text):
    return hashlib.sha256(normalize_report(text).encode('utf-8')).hexdigest()


def timestamp(value):
    if not isinstance(value, str):
        raise ObservationError('A native timestamp is missing')
    try:
        stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError as exc:
        raise ObservationError('A native timestamp is invalid') from exc
    if stamp.tzinfo is None:
        raise ObservationError('A native timestamp lacks a timezone')
    return stamp


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def observed_business_text(text):
    """Only strip a single, strict, trailing NOTIFY transport wrapper."""
    text = normalize_report(text)
    if '<heartbeat' not in text and '</heartbeat>' not in text:
        return text
    if text.count('<heartbeat>') != 1 or text.count('</heartbeat>') != 1:
        raise ObservationError('Ambiguous heartbeat wrapper')
    start = text.index('<heartbeat>')
    body, wrapper = text[:start], text[start:]
    if not body.rstrip(JS_SPACE) or not wrapper.endswith('</heartbeat>') or '<!' in wrapper or '<?' in wrapper:
        raise ObservationError('Heartbeat is not a trailing wrapper')
    try:
        root = ET.fromstring(wrapper)
    except ET.ParseError as exc:
        raise ObservationError('Invalid heartbeat wrapper') from exc
    if root.tag != 'heartbeat' or root.attrib or (root.text or '').strip():
        raise ObservationError('Unexpected heartbeat structure')
    children = list(root)
    if [child.tag for child in children] != ['automation_id', 'decision', 'message']:
        raise ObservationError('Unexpected heartbeat fields')
    if any(child.attrib or list(child) or (child.tail or '').strip() for child in children):
        raise ObservationError('Unexpected heartbeat nested content')
    if children[0].text != 'jobhackai-decisions' or children[1].text != 'NOTIFY' or not (children[2].text or '').strip():
        raise ObservationError('Completion requires the correct NOTIFY heartbeat')
    return normalize_report(body)


def api(method, path, body=None):
    """Only the installed authenticated allowlisted client handles credentials."""
    with tempfile.TemporaryDirectory(prefix='captain-observe-api-') as temporary:
        args = [NODE, str(CLIENT), method, path]
        if body is not None:
            payload = Path(temporary) / 'payload.json'
            payload.write_text(json.dumps(body), encoding='utf-8')
            payload.chmod(0o600)
            args.append(str(payload))
        result = subprocess.run(args, capture_output=True, text=True, timeout=40)
        if result.returncode:
            raise ObservationError('Canonical API rejected the observation operation; no completion is inferred')
        try:
            value = json.loads(result.stdout)
        except ValueError as exc:
            raise ObservationError('Canonical API response was not JSON') from exc
        if not isinstance(value, dict):
            raise ObservationError('Canonical API response was not an object')
        return value


def contract(detail, cycle_id):
    cycle = detail.get('cycle', {})
    report = detail.get('currentReport') or cycle.get('currentReport')
    if cycle.get('cycleId') != cycle_id or not isinstance(report, dict) or report.get('cycleId') != cycle_id:
        raise ObservationError('Canonical cycle or prepared report identity mismatch')
    if cycle.get('state') not in TERMINAL | {'awaiting_delivery'}:
        raise ObservationError('This cycle has no report awaiting delivery')
    if type(report.get('reportRevision')) is not int or report['reportRevision'] < 1:
        raise ObservationError('Canonical report revision is invalid')
    if normalize_report(report.get('markdown')) != report['markdown'] or digest(report['markdown']) != report.get('digest'):
        raise ObservationError('Canonical report text and digest disagree')
    if cycle.get('state') not in TERMINAL and report.get('decisionSnapshotVersion') != detail.get('decisionSnapshotVersion', cycle.get('decisionSnapshotVersion')):
        raise ObservationError('Decisions changed after the report was prepared')
    evidence = report.get('sourceEvidence', {})
    if not isinstance(evidence, dict):
        raise ObservationError('Prepared report source evidence is invalid')
    if evidence.get('destinationThreadId') != CAPTAIN:
        raise ObservationError('Prepared report does not target the fixed Captain thread')
    if cycle.get('assignment', {}).get('destinationThreadId', CAPTAIN) != CAPTAIN:
        raise ObservationError('Canonical assignment destination disagrees')
    turn = evidence.get('destinationTurnId')
    if not isinstance(turn, str) or not turn:
        raise ObservationError('Prepared report lacks its exact native turn ID')
    cursor = evidence.get('preparedTranscriptCursor')
    identity = evidence.get('transcriptFileIdentity', {})
    if type(cursor) is not int or cursor < 1 or any(type(identity.get(k)) is not int for k in ('device', 'inode')):
        raise ObservationError('Prepared transcript cursor or file identity is missing')
    lower_bound = max(timestamp(report.get('preparedAt')), timestamp(evidence.get('preparedAt')))
    binding = {'cycleId': cycle_id, 'reportRevision': report['reportRevision'], 'digest': report['digest'],
            'markdown': report['markdown'], 'decisionSnapshotVersion': report['decisionSnapshotVersion'],
            'destinationThreadId': CAPTAIN, 'turnId': turn, 'cursor': cursor,
            'identity': identity, 'notBefore': lower_bound.isoformat()}
    if cycle.get('state') in TERMINAL:
        verify_delivery_receipt(detail, binding)
    return binding


def verify_delivery_receipt(detail, binding, message_id=None):
    """A later decision must not invalidate an already committed delivery."""
    receipt = detail.get('deliveryObservation')
    if not isinstance(receipt, dict):
        raise ObservationError('Terminal cycle lacks its immutable delivery observation')
    expected = {'cycle_id': binding['cycleId'], 'report_revision': binding['reportRevision'],
                'digest': binding['digest'], 'decision_version': binding['decisionSnapshotVersion'],
                'destination_thread_id': binding['destinationThreadId'], 'observed_text': binding['markdown']}
    if any(receipt.get(key) != value for key, value in expected.items()):
        raise ObservationError('Terminal delivery observation differs from the prepared report')
    if not isinstance(receipt.get('message_id'), str) or not receipt['message_id']:
        raise ObservationError('Terminal delivery observation lacks its native message ID')
    if message_id is not None and receipt['message_id'] != message_id:
        raise ObservationError('Terminal delivery observation identifies a different native final')
    if timestamp(receipt.get('observed_at')) < timestamp(binding['notBefore']):
        raise ObservationError('Terminal delivery observation predates preparation')


def content_text(content, kind):
    if not isinstance(content, list) or not content:
        return None
    if any(not isinstance(part, dict) or part.get('type') != kind or not isinstance(part.get('text'), str) for part in content):
        return None
    return ''.join(part['text'] for part in content)


class TranscriptReader:
    """Append-only bounded reader. Retains only the expected final's small records."""
    def __init__(self, path, binding, max_bytes=64 * 1024 * 1024):
        self.path = Path(path)
        self.binding = binding
        self.position = binding['cursor']
        self.max_bytes = max_bytes
        self.responses = {}
        self.items = {}
        self.terminals = []
        self.records = 0
        self.skipping_partial = False
        with self._open() as stream:
            try:
                header = json.loads(stream.readline(1024 * 1024))
            except ValueError as exc:
                raise ObservationError('Native transcript header is invalid') from exc
            meta = header.get('payload', {})
            if header.get('type') != 'session_meta' or meta.get('session_id', meta.get('id')) != binding['destinationThreadId']:
                raise ObservationError('Native transcript belongs to a different thread')
            stream.seek(self.position - 1)
            self.skipping_partial = stream.read(1) != b'\n'

    def _open(self):
        stream = self.path.open('rb')
        stat = os.fstat(stream.fileno())
        expected = self.binding['identity']
        if stat.st_dev != expected['device'] or stat.st_ino != expected['inode'] or stat.st_size < self.position:
            stream.close()
            raise ObservationError('Native transcript was replaced or truncated')
        return stream

    def scan(self):
        with self._open() as stream:
            stream.seek(self.position)
            limit = os.fstat(stream.fileno()).st_size
            while self.position < limit:
                if self.position - self.binding['cursor'] >= self.max_bytes:
                    raise ObservationError('Bounded transcript scan exhausted; completion remains unconfirmed')
                start = self.position
                line = stream.readline(min(limit - start, self.max_bytes - (start - self.binding['cursor'])))
                if start + len(line) > limit:
                    line = line[:limit-start]
                if not line.endswith(b'\n'):
                    if len(line) >= self.max_bytes - (start - self.binding['cursor']):
                        raise ObservationError('Native record exceeded bounded transcript scan')
                    break  # A partial append is reread from its beginning next time.
                self.position = start + len(line)
                if self.skipping_partial:
                    self.skipping_partial = False
                    continue
                try:
                    record = json.loads(line)
                except ValueError as exc:
                    raise ObservationError('Malformed complete native transcript record') from exc
                self.records += 1
                self._accept(record, start, self.position)
        return self.match()

    def _accept(self, record, start, end):
        if not isinstance(record, dict):
            raise ObservationError('Invalid native transcript record')
        payload = record.get('payload', {})
        if not isinstance(payload, dict):
            return
        kind = record.get('type')
        turn = self.binding['turnId']
        target = False
        if kind == 'response_item' and payload.get('type') == 'message':
            meta = payload.get('internal_chat_message_metadata_passthrough', {})
            target = isinstance(meta, dict) and meta.get('turn_id') == turn
        elif kind == 'event_msg':
            target = payload.get('turn_id') == turn
        if not target:
            return
        metadata = record.get('metadata') or {}
        if not isinstance(metadata, dict) or metadata.get('client_authored') is True:
            return
        at = timestamp(record.get('timestamp'))
        if at < timestamp(self.binding['notBefore']):
            return
        provenance = {'start': start, 'end': end, 'timestamp': record['timestamp'], 'ordinal': record.get('ordinal')}
        if kind == 'response_item':
            if payload.get('role') != 'assistant' or payload.get('phase') != 'final_answer' or payload.get('status') != 'completed':
                return
            text = content_text(payload.get('content'), 'output_text')
            message_id = payload.get('id')
            if not isinstance(message_id, str) or not message_id or text is None:
                return
            retained = metadata.get('retained_source')
            if retained:
                identity = retained.get('id') if isinstance(retained, dict) else None
                if not isinstance(identity, dict) or identity.get('message_id') != message_id or identity.get('turn_id') != turn or identity.get('role') != 'assistant':
                    return
            # Retention projection completeness is not native message completion.
            # Acceptance still requires all three full-text witnesses in match().
            if retained:
                provenance['retainedSourceComplete'] = retained.get('complete')
            self._store_candidate(self.responses, message_id, text, provenance)
        elif payload.get('type') == 'item_completed':
            item = payload.get('item', {})
            if payload.get('thread_id') != self.binding['destinationThreadId'] or item.get('type') != 'AgentMessage' or item.get('phase') != 'final_answer':
                return
            text = content_text(item.get('content'), 'Text')
            if text is not None and isinstance(item.get('id'), str):
                self._store_candidate(self.items, item['id'], text, provenance)
        elif payload.get('type') == 'task_complete':
            # turn_id above identifies this completion; root_turn_id can name an ancestor.
            if isinstance(payload.get('root_turn_id'), str):
                provenance['rootTurnId'] = payload['root_turn_id']
            text = payload.get('last_agent_message')
            if isinstance(text, str) and self._matches(text):
                self.terminals.append({'text': text, **provenance})

    def _matches(self, text):
        try:
            observed = observed_business_text(text)
        except ObservationError:
            return False
        return observed == self.binding['markdown'] and digest(observed) == self.binding['digest']

    def _store_candidate(self, store, message_id, text, provenance):
        if self._matches(text):
            value = {'text': text, **provenance}
            if message_id in store and store[message_id]['text'] != text:
                raise ObservationError('Native message identity has conflicting text')
            store[message_id] = value

    def match(self):
        matches = []
        for message_id, response in self.responses.items():
            item = self.items.get(message_id)
            if not item or response['text'] != item['text']:
                continue
            for terminal in self.terminals:
                if terminal['text'] != response['text'] or terminal['start'] < max(response['start'], item['start']):
                    continue
                if timestamp(terminal['timestamp']) < max(timestamp(response['timestamp']), timestamp(item['timestamp'])):
                    continue
                matches.append({'messageId': message_id, 'observedText': self.binding['markdown'],
                                'finalizedAt': terminal['timestamp'], 'response': response,
                                'itemCompleted': item, 'taskComplete': terminal})
                break
        if len(matches) > 1:
            raise ObservationError('More than one matching native final exists; do not guess')
        return matches[0] if matches else None


def observation_body(binding, match):
    records = {key: {field: value for field, value in match[key].items() if field != 'text'}
               for key in ('response', 'itemCompleted', 'taskComplete')}
    return {'cycleId': binding['cycleId'], 'reportRevision': binding['reportRevision'], 'digest': binding['digest'],
            'destinationThreadId': binding['destinationThreadId'], 'messageId': match['messageId'],
            'observedText': match['observedText'], 'observedAt': utc_now(),
            'observationSource': 'persisted_transcript', 'turnId': binding['turnId'],
            'finalizedAt': match['finalizedAt'], 'sourceCursor': binding['cursor'],
            'observationEvidence': {'fileIdentity': binding['identity'], 'nativeRecords': records,
                                    'transportOnlyNormalization': True,
                                    'scope': 'Persisted Captain final, not screen view or human read receipt'}}


def observe(cycle_id, *, call_api=api, path=ROLLOUT, timeout=0, poll=2, dry_run=False,
            monotonic=time.monotonic, sleep=time.sleep):
    if not 0 <= timeout <= 600 or not 0.1 <= poll <= 10:
        raise ObservationError('Observer must be bounded to at most 600 seconds')
    endpoint = '/api/operating-cycles/' + quote(cycle_id, safe='')
    detail = call_api('GET', endpoint)
    binding = contract(detail, cycle_id)
    reader = TranscriptReader(path, binding)
    deadline = monotonic() + timeout
    while True:
        match = reader.scan()
        if match:
            # A decision/report revision can change during native readback.
            fresh = call_api('GET', endpoint)
            if contract(fresh, cycle_id) != binding:
                raise ObservationError('Prepared report changed during readback; no confirmation sent')
            body = observation_body(binding, match)
            if dry_run:
                return {'status': 'observed_not_confirmed', 'observation': body}
            if fresh['cycle']['state'] in TERMINAL:
                verify_delivery_receipt(fresh, binding, match['messageId'])
                return {'status': 'confirmed', 'cycleState': fresh['cycle']['state'],
                        'replayed': True, 'observation': body}
            result = call_api('POST', '/api/operating-cycles/confirm-delivery', body)
            if contract(result, cycle_id) != binding or result['cycle']['state'] not in TERMINAL:
                raise ObservationError('Confirmation response did not prove canonical cycle completion')
            verify_delivery_receipt(result, binding, match['messageId'])
            return {'status': 'confirmed', 'cycleState': result['cycle']['state'],
                    'replayed': bool(result.get('replayed')), 'observation': body}
        if detail['cycle']['state'] in TERMINAL:
            return {'status': 'terminal_without_local_match', 'cycleId': cycle_id,
                    'cycleState': detail['cycle']['state'], 'scannedBytes': reader.position-binding['cursor']}
        if monotonic() >= deadline:
            return {'status': 'awaiting_native_final', 'cycleId': cycle_id,
                    'scannedBytes': reader.position-binding['cursor'], 'recordsChecked': reader.records}
        sleep(min(poll, max(0, deadline-monotonic())))
        detail = call_api('GET', endpoint)
        if contract(detail, cycle_id) != binding:
            raise ObservationError('Prepared report changed while waiting; restart from canonical evidence')


def write_result(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        json.dump(value, stream, indent=2)
        stream.write('\n')
    temporary.chmod(0o600)
    os.replace(temporary, path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['check', 'watch'])
    parser.add_argument('--cycle', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--timeout', type=float, default=300)
    parser.add_argument('--poll', type=float, default=2)
    parser.add_argument('--dry-run', action='store_true', help='Read native evidence without posting confirmation')
    args = parser.parse_args()
    try:
        result = observe(args.cycle, timeout=args.timeout if args.command == 'watch' else 0,
                         poll=args.poll, dry_run=args.dry_run)
    except (ObservationError, OSError, subprocess.TimeoutExpired) as exc:
        result = {'status': 'blocked', 'cycleId': args.cycle, 'reason': str(exc)}
    write_result(args.output, result)
    print(json.dumps({key: value for key, value in result.items() if key != 'observation'}))
    return 0 if result['status'] in {'confirmed', 'observed_not_confirmed'} else 2


if __name__ == '__main__':
    raise SystemExit(main())
