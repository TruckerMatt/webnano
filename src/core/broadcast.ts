/**
 * Node answers that mean the block itself is unacceptable, so it cannot have been published.
 * "Old block" and "Fork" are not here: our block may be the one the node already has. Neither is
 * "Gap previous": the node keeps such a block and can still accept it later.
 */
export const DEFINITIVE_REJECTION_RE =
  /bad signature|bad work|insufficient work|work is (?:insufficient|less than)|negative spend|unreceivable|block is invalid|invalid block|balance and amount delta|cannot follow the previous/i;
