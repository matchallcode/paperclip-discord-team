from unittest import TestCase
from muse import dispatchable


class MuseDispatch(TestCase):
    def test_expiry_permits_only_fresh_ready_assignments(self):
        previous = dict(status='error', lifecycleState='ready',
                        errorReason='Muse assignment acceptance or execution authority expired.')
        self.assertTrue(dispatchable(previous))
        for change in [dict(status='paused'),dict(status='terminated'),dict(lifecycleState='paused'),
                       dict(pauseReason='owner'),dict(errorReason='another failure'),dict(lifecycleState=None)]:
            self.assertFalse(dispatchable({**previous,**change}))
