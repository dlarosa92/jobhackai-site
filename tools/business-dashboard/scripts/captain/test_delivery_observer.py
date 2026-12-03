import copy
import json
from pathlib import Path
import tempfile
import unittest

import delivery_observer as observer


class FakeAPI:
    def __init__(self, detail):
        self.detail = copy.deepcopy(detail)
        self.calls = []
        self.before_get = None
        self.before_post = None
        self.observation = None

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        if method == 'GET':
            if self.before_get:
                self.before_get(self)
            return copy.deepcopy(self.detail)
        if self.before_post:
            self.before_post(self)
        report = self.detail['currentReport']
        if report['decisionSnapshotVersion'] != self.detail['decisionSnapshotVersion']:
            raise observer.ObservationError('Server rejected stale decisions at commit')
        if body['digest'] != report['digest'] or body['reportRevision'] != report['reportRevision']:
            raise observer.ObservationError('Server rejected replaced report')
        if body['observedText'] != report['markdown']:
            raise observer.ObservationError('Server rejected different text')
        replay = self.observation is not None
        if replay and self.observation['messageId'] != body['messageId']:
            raise observer.ObservationError('Server rejected duplicate different message')
        self.observation = copy.deepcopy(body)
        self.detail['cycle']['state'] = 'completed'
        self.detail['deliveryObservation'] = {
            'cycle_id': body['cycleId'], 'report_revision': body['reportRevision'],
            'digest': body['digest'], 'decision_version': report['decisionSnapshotVersion'],
            'destination_thread_id': body['destinationThreadId'], 'observed_text': body['observedText'],
            'message_id': body['messageId'], 'observed_at': body['observedAt']}
        return {**copy.deepcopy(self.detail), 'replayed': replay}


class DeliveryObserverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / 'rollout.jsonl'
        self.header = {'type': 'session_meta', 'payload': {'session_id': observer.CAPTAIN}}
        self.path.write_text(json.dumps(self.header)+'\n')
        self.text = 'Local: four reviewed corrections remain pending.\nCore: the report was delivered.'
        self.turn = 'turn-current-assignment'
        stat = self.path.stat()
        self.detail = {
            'cycle': {'cycleId': 'cycle-current', 'state': 'awaiting_delivery',
                      'assignment': {'destinationThreadId': observer.CAPTAIN}},
            'decisionSnapshotVersion': 4,
            'currentReport': {'cycleId': 'cycle-current', 'reportRevision': 2,
                              'digest': observer.digest(self.text), 'markdown': self.text,
                              'decisionSnapshotVersion': 4, 'preparedAt': '2026-12-03T16:00:00Z',
                              'sourceEvidence': {'preparedAt': '2026-12-03T15:59:59.900Z',
                                  'destinationThreadId': observer.CAPTAIN, 'destinationTurnId': self.turn,
                                  'preparedTranscriptCursor': stat.st_size,
                                  'transcriptFileIdentity': {'device': stat.st_dev, 'inode': stat.st_ino}}}}
        self.api = FakeAPI(self.detail)

    def tearDown(self):
        self.temp.cleanup()

    def records(self, text=None, turn=None, thread=None, message_id='msg-final', timestamp='2026-12-03T16:00:01Z'):
        text = self.text if text is None else text
        turn = self.turn if turn is None else turn
        item = {'timestamp': timestamp, 'type': 'event_msg', 'ordinal': 101,
                'payload': {'type': 'item_completed', 'thread_id': thread or observer.CAPTAIN,
                            'turn_id': turn, 'item': {'type': 'AgentMessage', 'id': message_id,
                                'phase': 'final_answer', 'content': [{'type': 'Text', 'text': text}]}}}
        response = {'timestamp': timestamp, 'type': 'response_item', 'ordinal': 102,
                    'payload': {'type': 'message', 'id': message_id, 'status': 'completed',
                        'role': 'assistant', 'phase': 'final_answer',
                        'content': [{'type': 'output_text', 'text': text}],
                        'internal_chat_message_metadata_passthrough': {'turn_id': turn}},
                    'metadata': {'client_authored': False, 'retained_source': {'complete': True,
                        'id': {'message_id': message_id, 'turn_id': turn, 'role': 'assistant'}}}}
        terminal = {'timestamp': timestamp, 'type': 'event_msg', 'ordinal': 103,
                    'payload': {'type': 'task_complete', 'turn_id': turn, 'root_turn_id': turn,
                                'last_agent_message': text}}
        return [item, response, terminal]

    def append(self, records):
        with self.path.open('a') as stream:
            for record in records:
                stream.write(json.dumps(record)+'\n')

    def run_observer(self, **kwargs):
        return observer.observe('cycle-current', call_api=self.api, path=self.path, **kwargs)

    def assert_not_confirmed(self):
        result = self.run_observer()
        self.assertEqual(result['status'], 'awaiting_native_final')
        self.assertFalse(any(call[0] == 'POST' for call in self.api.calls))

    def test_exact_native_final_confirms_once_and_retries_idempotently(self):
        self.append(self.records())
        first = self.run_observer()
        self.assertEqual(first['status'], 'confirmed')
        self.assertFalse(first['replayed'])
        again = self.run_observer()
        self.assertTrue(again['replayed'])
        body = self.api.observation
        self.assertEqual(body['turnId'], self.turn)
        self.assertEqual(body['digest'], observer.digest(body['observedText']))
        self.assertEqual(body['observationSource'], 'persisted_transcript')
        self.assertEqual(body['sourceCursor'], self.detail['currentReport']['sourceEvidence']['preparedTranscriptCursor'])
        self.assertEqual(set(body['observationEvidence']['nativeRecords']), {'response', 'itemCompleted', 'taskComplete'})
        self.assertNotIn('text', body['observationEvidence']['nativeRecords']['response'])

    def test_dry_readback_does_not_post(self):
        self.append(self.records())
        self.assertEqual(self.run_observer(dry_run=True)['status'], 'observed_not_confirmed')
        self.assertFalse(any(call[0] == 'POST' for call in self.api.calls))

    def continued_records(self):
        records = self.records()
        records[1]['metadata']['retained_source']['complete'] = False
        records[2]['payload']['root_turn_id'] = 'historical-root-turn'
        return records

    def reset_native_fixture(self):
        self.path.write_text(json.dumps(self.header)+'\n')
        self.api = FakeAPI(self.detail)

    def test_complete_native_witnesses_do_not_depend_on_retained_projection_completeness(self):
        records = self.records()
        records[1]['metadata']['retained_source']['complete'] = False
        self.append(records)
        self.assertEqual(self.run_observer()['status'], 'confirmed')

    def test_current_terminal_turn_can_retain_a_historical_root_turn(self):
        records = self.records()
        records[2]['payload']['root_turn_id'] = 'historical-root-turn'
        self.append(records)
        self.assertEqual(self.run_observer()['status'], 'confirmed')

    def test_continued_turn_requires_all_three_exact_native_witnesses(self):
        self.append(self.continued_records())
        result = self.run_observer(dry_run=True)
        self.assertEqual(result['status'], 'observed_not_confirmed')
        self.assertEqual(result['observation']['turnId'], self.turn)
        self.assertEqual(result['observation']['messageId'], 'msg-final')
        self.assertEqual(result['observation']['digest'], observer.digest(self.text))
        self.assertEqual(set(result['observation']['observationEvidence']['nativeRecords']),
                         {'response', 'itemCompleted', 'taskComplete'})
        self.assertFalse(any(call[0] == 'POST' for call in self.api.calls))

    def test_continued_turn_missing_any_witness_is_not_completion(self):
        for missing in range(3):
            with self.subTest(missing=missing):
                self.reset_native_fixture()
                self.append([row for index, row in enumerate(self.continued_records()) if index != missing])
                self.assert_not_confirmed()

    def test_continued_turn_partial_or_foreign_witness_is_not_completion(self):
        for index in range(3):
            for kind in ('partial', 'foreign_turn', 'client_authored'):
                with self.subTest(index=index, kind=kind):
                    self.reset_native_fixture()
                    records = self.continued_records()
                    row = records[index]
                    if kind == 'client_authored':
                        row.setdefault('metadata', {})['client_authored'] = True
                    elif kind == 'foreign_turn':
                        target = row['payload']['internal_chat_message_metadata_passthrough'] if index == 1 else row['payload']
                        target['turn_id'] = 'foreign-current-turn'
                    elif index == 0:
                        row['payload']['item']['content'][0]['text'] = self.text[:10]
                    elif index == 1:
                        row['payload']['content'][0]['text'] = self.text[:10]
                    else:
                        row['payload']['last_agent_message'] = self.text[:10]
                    self.append(records)
                    self.assert_not_confirmed()

    def test_retained_projection_identity_still_must_match_the_native_response(self):
        for field, value in [('message_id', 'different-message'), ('turn_id', 'old-turn'), ('role', 'user')]:
            with self.subTest(field=field):
                self.reset_native_fixture()
                records = self.continued_records()
                records[1]['metadata']['retained_source']['id'][field] = value
                self.append(records)
                self.assert_not_confirmed()

    def test_incomplete_retained_projection_with_malformed_identity_is_rejected(self):
        for identity in (None, {}, [], 'not-an-identity'):
            with self.subTest(identity=identity):
                self.reset_native_fixture()
                records = self.continued_records()
                records[1]['metadata']['retained_source']['id'] = identity
                self.append(records)
                self.assert_not_confirmed()

    def test_continued_turn_rejects_wrong_message_destination_and_unfinished_response(self):
        for kind in ('message', 'destination', 'unfinished', 'missing_current_turn'):
            with self.subTest(kind=kind):
                self.reset_native_fixture()
                records = self.continued_records()
                if kind == 'message':
                    records[0]['payload']['item']['id'] = 'different-message'
                elif kind == 'destination':
                    records[0]['payload']['thread_id'] = 'different-chat'
                elif kind == 'unfinished':
                    records[1]['payload']['status'] = 'in_progress'
                else:
                    records[2]['payload'].pop('turn_id')
                    records[2]['payload']['root_turn_id'] = self.turn
                self.append(records)
                self.assert_not_confirmed()

    def test_strict_notify_wrapper_is_transport_only(self):
        full = self.text+'\n\n<heartbeat>\n<automation_id>jobhackai-decisions</automation_id>\n<decision>NOTIFY</decision>\n<message>Four decisions remain.</message>\n</heartbeat>'
        self.append(self.records(text=full))
        self.assertEqual(self.run_observer()['status'], 'confirmed')
        self.assertEqual(self.api.observation['observedText'], self.text)

    def test_skip_or_different_automation_wrapper_rejected(self):
        for wrapper in [
            '<heartbeat><automation_id>jobhackai-decisions</automation_id><decision>SKIP</decision><message>Skip</message></heartbeat>',
            '<heartbeat><automation_id>other</automation_id><decision>NOTIFY</decision><message>Notify</message></heartbeat>',
            '<heartbeat><automation_id>jobhackai-decisions</automation_id><decision>NOTIFY</decision><message>Notify</message><extra/></heartbeat>',
            '<heartbeat><automation_id>jobhackai-decisions</automation_id><decision>NOTIFY</decision><message>Notify</message></heartbeat>extra']:
            with self.subTest(wrapper=wrapper):
                with self.assertRaises(observer.ObservationError):
                    observer.observed_business_text(self.text+'\n'+wrapper)

    def test_internal_whitespace_and_punctuation_are_not_fuzzy_matched(self):
        self.append(self.records(text=self.text.replace('four reviewed', 'four  reviewed')))
        self.assert_not_confirmed()

    def test_js_normalization_preserves_non_js_whitespace(self):
        self.assertEqual(observer.normalize_report('\ufeffe\u0301\r\nline\r\n '), 'é\nline')
        self.assertEqual(observer.normalize_report('\u0085text\u0085'), '\u0085text\u0085')

    def test_old_gmail_question_is_not_current_assignment(self):
        self.append(self.records(text='Here is how you get write access to Gmail.'))
        self.assert_not_confirmed()

    def test_partial_report_is_not_completion(self):
        self.append(self.records(text=self.text.split('\n')[0]))
        self.assert_not_confirmed()

    def test_user_copy_tool_output_and_reasoning_are_rejected(self):
        for role, phase in [('user', 'final_answer'), ('tool', 'final_answer'), ('assistant', 'analysis'), ('assistant', 'commentary')]:
            records = self.records(message_id=role+phase)
            records[1]['payload'].update(role=role, phase=phase)
            self.append(records)
        self.assert_not_confirmed()

    def test_uncompleted_or_client_authored_response_rejected(self):
        for change in ['in_progress', 'client_authored']:
            records = self.records(message_id=change)
            if change == 'in_progress':
                records[1]['payload']['status'] = 'in_progress'
            else:
                records[1]['metadata']['client_authored'] = True
            self.append(records)
        self.assert_not_confirmed()

    def test_same_text_in_old_turn_is_rejected(self):
        self.append(self.records(turn='old-assignment'))
        self.assert_not_confirmed()

    def test_same_text_before_preparation_time_is_rejected(self):
        self.append(self.records(timestamp='2026-12-03T15:59:59Z'))
        self.assert_not_confirmed()

    def test_same_text_before_canonical_cursor_is_rejected(self):
        self.append(self.records())
        self.api.detail['currentReport']['sourceEvidence']['preparedTranscriptCursor'] = self.path.stat().st_size
        self.assert_not_confirmed()

    def test_missing_final_native_event_or_terminal_is_not_completion(self):
        for missing in range(3):
            records = self.records(message_id='missing'+str(missing))
            self.append([record for index, record in enumerate(records) if index != missing])
        self.assert_not_confirmed()

    def test_terminal_wrong_text_or_wrong_turn_is_not_completion(self):
        records = self.records()
        records[2]['payload']['last_agent_message'] = 'Other question answered.'
        self.append(records)
        self.assert_not_confirmed()

    def test_terminal_before_final_record_is_rejected(self):
        records = self.records()
        self.append([records[2], records[0], records[1]])
        self.assert_not_confirmed()

    def test_item_wrong_thread_is_rejected(self):
        self.append(self.records(thread='different-chat'))
        self.assert_not_confirmed()

    def test_duplicated_native_finals_are_ambiguous(self):
        self.append(self.records(message_id='first')+self.records(message_id='second'))
        with self.assertRaisesRegex(observer.ObservationError, 'More than one'):
            self.run_observer()

    def test_pending_partial_append_waits_for_completion(self):
        records = self.records()
        self.append(records[:2])
        terminal = (json.dumps(records[2])+'\n').encode()
        with self.path.open('ab') as stream:
            stream.write(terminal[:40])
        binding = observer.contract(self.api.detail, 'cycle-current')
        reader = observer.TranscriptReader(self.path, binding)
        self.assertIsNone(reader.scan())
        with self.path.open('ab') as stream:
            stream.write(terminal[40:])
        self.assertEqual(reader.scan()['messageId'], 'msg-final')

    def test_partial_record_already_present_at_prepare_is_never_new_evidence(self):
        records = self.records()
        first = (json.dumps(records[0])+'\n').encode()
        with self.path.open('ab') as stream:
            stream.write(first[:40])
        self.api.detail['currentReport']['sourceEvidence']['preparedTranscriptCursor'] = self.path.stat().st_size
        with self.path.open('ab') as stream:
            stream.write(first[40:])
        self.append(records[1:])
        self.assert_not_confirmed()

    def test_native_file_rotation_or_truncation_rejected(self):
        original = self.path.read_bytes()
        self.path.unlink()
        self.path.write_bytes(original)
        # Force a guaranteed different inode identity, even on aggressive inode reuse.
        self.api.detail['currentReport']['sourceEvidence']['transcriptFileIdentity']['inode'] = -1
        with self.assertRaisesRegex(observer.ObservationError, 'replaced or truncated'):
            self.run_observer()
        self.api.detail['currentReport']['sourceEvidence']['transcriptFileIdentity']['inode'] = self.path.stat().st_ino
        self.path.write_bytes(b'')
        with self.assertRaisesRegex(observer.ObservationError, 'replaced or truncated'):
            self.run_observer()

    def test_wrong_session_header_rejected(self):
        self.path.write_text(json.dumps({'type': 'session_meta', 'payload': {'id': 'wrong-thread-'+('x'*60)}})+'\n')
        with self.assertRaisesRegex(observer.ObservationError, 'different thread'):
            self.run_observer()

    def test_stale_decisions_rejected_before_any_transcript_confirmation(self):
        self.append(self.records())
        self.api.detail['decisionSnapshotVersion'] = 5
        with self.assertRaisesRegex(observer.ObservationError, 'Decisions changed'):
            self.run_observer()
        self.assertFalse(any(call[0] == 'POST' for call in self.api.calls))

    def test_report_changed_during_readback_rejected_before_post(self):
        self.append(self.records())
        def change(api):
            if len(api.calls) == 2:
                api.detail['currentReport']['reportRevision'] = 3
        self.api.before_get = change
        with self.assertRaisesRegex(observer.ObservationError, 'changed during readback'):
            self.run_observer()
        self.assertFalse(any(call[0] == 'POST' for call in self.api.calls))

    def test_decision_race_at_commit_is_not_claimed_complete(self):
        self.append(self.records())
        self.api.before_post = lambda api: api.detail.update(decisionSnapshotVersion=5)
        with self.assertRaisesRegex(observer.ObservationError, 'Server rejected stale'):
            self.run_observer()
        self.assertIsNone(self.api.observation)
        self.assertEqual(self.api.detail['cycle']['state'], 'awaiting_delivery')

    def test_later_decision_does_not_invalidate_committed_delivery_retry(self):
        self.append(self.records())
        self.run_observer()
        self.api.detail['decisionSnapshotVersion'] = 5
        result = self.run_observer()
        self.assertEqual(result['status'], 'confirmed')
        self.assertTrue(result['replayed'])
        self.assertEqual(len([call for call in self.api.calls if call[0] == 'POST']), 1)

    def test_decision_after_commit_before_response_preserves_historical_completion(self):
        self.append(self.records())
        def race(method, path, body=None):
            result = self.api(method, path, body)
            if method == 'POST':
                self.api.detail['decisionSnapshotVersion'] = 5
                result['decisionSnapshotVersion'] = 5
            return result
        result = observer.observe('cycle-current', call_api=race, path=self.path)
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(self.api.detail['deliveryObservation']['decision_version'], 4)

    def test_terminal_without_receipt_or_different_native_message_is_rejected(self):
        self.append(self.records())
        self.run_observer()
        self.api.detail['deliveryObservation']['message_id'] = 'different-final'
        with self.assertRaisesRegex(observer.ObservationError, 'different native final'):
            self.run_observer()
        del self.api.detail['deliveryObservation']
        with self.assertRaisesRegex(observer.ObservationError, 'lacks its immutable'):
            self.run_observer()

    def test_success_without_terminal_canonical_state_is_rejected(self):
        self.append(self.records())
        def incomplete(method, path, body=None):
            return copy.deepcopy(self.detail)
        with self.assertRaisesRegex(observer.ObservationError, 'did not prove'):
            observer.observe('cycle-current', call_api=incomplete, path=self.path)

    def test_bounded_watch_observes_append_and_exits(self):
        clock = [0]
        def sleep(seconds):
            clock[0] += seconds
            if clock[0] == 2:
                self.append(self.records())
        result = self.run_observer(timeout=4, poll=2, monotonic=lambda: clock[0], sleep=sleep)
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(clock[0], 2)

    def test_watch_timeout_never_completes_cycle(self):
        clock = [0]
        result = self.run_observer(timeout=4, poll=2, monotonic=lambda: clock[0], sleep=lambda seconds: clock.__setitem__(0, clock[0]+seconds))
        self.assertEqual(result['status'], 'awaiting_native_final')
        self.assertEqual(clock[0], 4)
        self.assertFalse(any(call[0] == 'POST' for call in self.api.calls))

    def test_missing_canonical_cursor_does_not_fall_back_to_history_search(self):
        self.append(self.records())
        del self.api.detail['currentReport']['sourceEvidence']['preparedTranscriptCursor']
        with self.assertRaisesRegex(observer.ObservationError, 'cursor or file identity'):
            self.run_observer()

    def test_scan_budget_fails_closed(self):
        self.append(self.records())
        reader = observer.TranscriptReader(self.path, observer.contract(self.api.detail, 'cycle-current'), max_bytes=20)
        with self.assertRaisesRegex(observer.ObservationError, 'bounded transcript scan'):
            reader.scan()

    def test_evidence_file_is_private_and_contains_only_bounded_observation(self):
        self.append(self.records())
        result = self.run_observer(dry_run=True)
        target = Path(self.temp.name)/'receipt.json'
        observer.write_result(target, result)
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertLess(target.stat().st_size, 5000)


if __name__ == '__main__':
    unittest.main()
