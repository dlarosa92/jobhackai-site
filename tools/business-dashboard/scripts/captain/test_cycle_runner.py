import asyncio
import copy
import io
from contextlib import redirect_stdout
import json
from pathlib import Path
import tempfile
from datetime import datetime, timezone
import unittest
from unittest.mock import AsyncMock, patch
import cycle_runner as runner
from install_runtime import replace_section


class EvidenceAndAssignmentTests(unittest.TestCase):
    def evidence(self):
        return {'summary':'Today’s checked business results.',
                'workflows':[{'workflow':name,'scope':'Core and Local','outcome':'progressed',
                              'whatChanged':'A supported result.','nextAction':'Check the next applicable result.',
                              'evidence':[{'reference':'native:receipt-1','fact':'The actual source result.','observedAt':'2026-12-03T12:00:00Z'}]}
                             for name in runner.WORKFLOWS],
                'requiredWorkflowOutcomes':[{'runId':'native-run','outcome':'advanced'}]}

    def envelope(self):
        return {'error':None,'turn_status':'completed','ephemeral':True,
                'thread_id':'temporary-worker','model':'gpt-6-astra',
                'result':{'cycle_id':'cycle-1','cycle_version':7,'assignment_digest':runner.digest('Current scheduled work'),
                          'approved_for_report':True,'gaps':[],'checkpoint_receipt':'last','source_receipt':'sources'},
                'trace':[{'kind':'checkpoint_read','receipt':'first'},
                         {'kind':'sources_read','receipt':'sources'},
                         {'kind':'checkpoint_read','receipt':'last'}]}

    def test_missing_workstream_cannot_count_as_no_activity(self):
        evidence=self.evidence();evidence['workflows'].pop()
        with self.assertRaises(ValueError):runner.validate_evidence(evidence)

    def test_block_requires_observed_reason(self):
        evidence=self.evidence();evidence['workflows'][0]['outcome']='blocked'
        with self.assertRaises(ValueError):runner.validate_evidence(evidence)
        evidence['workflows'][0]['blocker']='Actual provider sign-in is unavailable.'
        runner.validate_evidence(evidence)

    def test_unreadable_source_can_be_reported_blocked_without_invented_facts(self):
        evidence=self.evidence()
        evidence['workflows'][0].update(outcome='blocked',evidence=[],
            blocker='The provider read returned sign-in required; the sign-in handoff remains pending.')
        evidence['requiredWorkflowOutcomes'][0]['outcome']='blocked'
        result=runner.validate_evidence(evidence)
        self.assertEqual(result['workflows'][0]['outcome'],'blocked')
        self.assertEqual(result['workflows'][0]['evidence'],[])
        self.assertIn('Blocked: The provider read returned sign-in required',runner.render(result,[]))

    def test_empty_source_evidence_does_not_support_nonblocked_outcomes(self):
        for outcome in ('progressed','preserved','not_due'):
            with self.subTest(outcome=outcome):
                evidence=self.evidence()
                evidence['workflows'][0].update(outcome=outcome,evidence=[],nextDue='2099-01-01T00:00:00Z')
                with self.assertRaisesRegex(ValueError,'actual source evidence'):
                    runner.validate_evidence(evidence)

    def test_empty_blocked_source_still_requires_meaningful_reason_and_native_receipt(self):
        for reason in ('','   ',None):
            with self.subTest(reason=reason):
                evidence=self.evidence()
                evidence['workflows'][0].update(outcome='blocked',evidence=[],blocker=reason)
                with self.assertRaisesRegex(ValueError,'observed reason'):
                    runner.validate_evidence(evidence)
        evidence['workflows'][0]['blocker']='Observed sign-in requirement.'
        evidence['requiredWorkflowOutcomes']=[]
        with self.assertRaisesRegex(ValueError,'Native source/work stage receipts'):
            runner.validate_evidence(evidence)

    def test_blocked_source_cannot_bypass_source_dates_when_evidence_is_supplied(self):
        evidence=self.evidence()
        evidence['workflows'][0].update(outcome='blocked',blocker='Observed sign-in requirement.')
        evidence['workflows'][0]['evidence'][0]['observedAt']='2099-01-01T00:00:00Z'
        with self.assertRaisesRegex(ValueError,'future source evidence'):
            runner.validate_evidence(evidence)

    def test_prepare_retains_native_failure_without_inventing_a_business_block(self):
        evidence=self.evidence()
        evidence['summary']='Business results are preserved, but native preparation closeout failed and remains blocked.'
        evidence['requiredWorkflowOutcomes'][0]['outcome']='failed'
        cycle={'cycleId':'cycle-1','version':7,'assignment':'Current scheduled work'}
        state={'productionReviews':[],'decisionSnapshotVersion':0}
        trigger={'turnId':'turn-1','model':'gpt-6-astra','effort':'high'}
        with tempfile.TemporaryDirectory() as directory:
            source=Path(directory)/'evidence.json';source.write_text(json.dumps(evidence))
            rollout=Path(directory)/'rollout.jsonl';rollout.write_text('')
            with patch.object(runner,'current',return_value=(cycle,state)), \
                 patch.object(runner,'inspect_trigger',return_value=trigger), \
                 patch.object(runner.bounded_engine,'run_job',new=AsyncMock(return_value=self.envelope())), \
                 patch.object(runner,'api',return_value={}) as api, \
                 patch.object(runner,'ROLLOUT',rollout), redirect_stdout(io.StringIO()):
                asyncio.run(runner.prepare('cycle-1',source,Path(directory)/'prepared','turn-1'))
            payload=api.call_args.args[2]
            self.assertTrue(payload['hasBlocks'])
            self.assertTrue(all(row['outcome']=='progressed' for row in payload['sourceEvidence']['workflows']))
            self.assertEqual(payload['requiredWorkflowOutcomes'][0]['outcome'],'failed')
            self.assertIn('native preparation closeout failed',payload['markdown'])

    def test_overdue_work_cannot_be_marked_not_due(self):
        evidence=self.evidence();evidence['workflows'][0].update(outcome='not_due',nextDue='2026-12-01T15:00:00Z')
        with self.assertRaises(ValueError):runner.validate_evidence(evidence)

    def test_future_source_time_rejected(self):
        evidence=self.evidence();evidence['workflows'][0]['evidence'][0]['observedAt']='2099-01-01T00:00:00Z'
        with self.assertRaises(ValueError):runner.validate_evidence(evidence)

    def test_native_stage_receipts_required(self):
        evidence=self.evidence();evidence['requiredWorkflowOutcomes']=[]
        with self.assertRaises(ValueError):runner.validate_evidence(evidence)

    def check(self,envelope):
        return runner.validate_worker(envelope,{'cycleId':'cycle-1','version':7,'assignment':'Current scheduled work'},'source-digest')

    def test_old_gmail_assignment_rejected(self):
        envelope=self.envelope();envelope['result']['assignment_digest']=runner.digest('How do you get write access to Gmail?')
        with self.assertRaises(ValueError):self.check(envelope)

    def test_stale_checkpoint_rejected(self):
        envelope=self.envelope();envelope['result']['checkpoint_receipt']='first'
        with self.assertRaises(ValueError):self.check(envelope)

    def test_after_compaction_must_reread_assignment_first(self):
        envelope=self.envelope();envelope['trace'].insert(1,{'kind':'compaction_completed'})
        with self.assertRaises(ValueError):self.check(envelope)
        envelope['trace'].insert(2,{'kind':'checkpoint_read','receipt':'recovered'})
        self.check(envelope)

    def test_incomplete_review_is_not_accepted(self):
        envelope=self.envelope();envelope['result']['gaps']=['Source date does not support the current-status claim.']
        with self.assertRaises(ValueError):self.check(envelope)

    def test_missing_packet_stays_visible(self):
        report=runner.render(self.evidence(),[{'itemId':'pending-local-fix','title':'Local fix','status':'needs_packet'}])
        self.assertIn('pending-local-fix',report)
        self.assertIn('review packet is incomplete',report)
        self.assertNotIn('None in the current',report)

    def test_one_resolved_decision_does_not_hide_another(self):
        report=runner.render(self.evidence(),[{'itemId':'resolved','status':'approved'},
            {'itemId':'pending-local-fix','title':'Local fix','status':'needs_packet'}])
        self.assertIn('pending-local-fix',report)
        self.assertNotIn('#review-resolved',report)

    def test_bootstrap_reuses_assignment_and_exposes_unfinished_work(self):
        trigger={'turnId':'turn-1','trigger':'2026-12-03T12:00:00Z','turnTrigger':'composer','model':'gpt-6-astra','effort':'high'}
        existing={'cycleId':'captain-manual-turn-1','state':'running'}
        with patch.object(runner,'inspect_trigger',return_value=trigger),patch.object(runner,'api',return_value={'active':[existing],'recent':[]}) as call,patch.object(runner,'current',return_value=(existing,{'cycle':existing})):
            result=runner.bootstrap()
        self.assertTrue(result['reused'])
        self.assertEqual(result['unfinishedCycles'],[])
        self.assertEqual(result['state'],'resume_current_assignment')
        self.assertEqual(call.call_count,1)

    def test_bootstrap_refuses_silent_model_substitution(self):
        with patch.object(runner,'inspect_trigger',return_value={'model':'different','effort':'high'}),patch.object(runner,'api') as call:
            with self.assertRaises(ValueError):runner.bootstrap()
        call.assert_not_called()

    def test_same_scheduled_trigger_keeps_slot_across_later_boundary(self):
        trigger={'turnId':'turn-1','trigger':'2026-12-03T15:04:00Z','turnTrigger':'automation_heartbeat_scheduled','model':'gpt-6-astra','effort':'high'}
        existing={'cycleId':'captain-scheduled-20261203T150000Z','state':'running'}
        class Later(datetime):
            @classmethod
            def now(cls,tz=None):return datetime(2026,12,3,17,5,tzinfo=timezone.utc)
        with patch.object(runner,'datetime',Later),patch.object(runner,'inspect_trigger',return_value=trigger),patch.object(runner,'api',return_value={'active':[existing],'recent':[]}) as call,patch.object(runner,'current',return_value=(existing,{'cycle':existing})):
            result=runner.bootstrap()
        self.assertTrue(result['reused'])
        self.assertEqual(result['current']['cycle']['cycleId'],existing['cycleId'])
        self.assertEqual(call.call_count,1)

    def test_early_trigger_has_one_fixed_upcoming_slot(self):
        trigger={'trigger':'2026-12-03T16:54:00Z','turnTrigger':'automation_heartbeat_scheduled'}
        self.assertEqual(runner.slot_from_trigger(trigger),datetime(2026,12,3,17,0,tzinfo=timezone.utc))

    def test_terminal_assignment_explicitly_forbids_replay(self):
        trigger={'turnId':'turn-1','trigger':'2026-12-03T12:00:00Z','turnTrigger':'composer','model':'gpt-6-astra','effort':'high'}
        existing={'cycleId':'captain-manual-turn-1','state':'finished_with_blocks'}
        with patch.object(runner,'inspect_trigger',return_value=trigger),patch.object(runner,'api',return_value={'active':[],'recent':[existing]}) as call,patch.object(runner,'current',return_value=(existing,{'cycle':existing})):
            result=runner.bootstrap()
        self.assertEqual(result['state'],'already_complete_do_not_repeat')
        self.assertEqual(call.call_count,1)

    def test_instruction_replacement_preserves_unrelated_history(self):
        old='# Title\n\n## Before\nPreserve\n\n## Obsolete\nOld active rule\n\n## History\nUseful receipt\n'
        result=replace_section(old,'Obsolete','## Current\nVerified replacement\n')
        self.assertIn('Useful receipt',result)
        self.assertIn('Preserve',result)
        self.assertNotIn('Old active rule',result)
        self.assertEqual(replace_section(result,'Current','## Current\nVerified replacement\n'),result)

    def test_idle_last_turn_cannot_be_adopted_as_new_work(self):
        records=[{'type':'event_msg','timestamp':'2026-12-03T12:00:00Z','payload':{'type':'task_started','turn_id':'old-turn','turn_attribution':{'turn_trigger':'composer'}}},
                 {'type':'turn_context','payload':{'turn_id':'old-turn','model':'gpt-6-astra','effort':'high'}},
                 {'type':'event_msg','payload':{'type':'task_complete','turn_id':'old-turn'}}]
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'rollout.jsonl';path.write_text(''.join(json.dumps(r)+'\n' for r in records))
            with patch.object(runner,'ROLLOUT',path):
                with self.assertRaisesRegex(ValueError,'turn has ended'):runner.inspect_trigger()

    def test_requested_changes_are_team_work_not_another_owner_approval(self):
        row={'itemId':'local-fix','status':'changes_requested','needsOwnerDecision':True,
             'packet':{'title':'Local fix'},'decision':{'note':'Correct the phone number.'}}
        report=runner.render(self.evidence(),[row])
        self.assertIn('You requested changes: Correct the phone number.',report)
        self.assertIn('team must update this packet',report)


if __name__=='__main__':unittest.main()
