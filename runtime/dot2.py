"""Use the shared Dot adapter with independent credentials and pinned scope."""
from dot import Dot as PrimaryDot, cli

class Dot(PrimaryDot):
    def __init__(self):
        super().__init__('dot2')

if __name__=='__main__': cli('dot2')
