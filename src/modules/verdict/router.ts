import type { EntityType } from '../../core/types.ts';
import type { Checker } from './types.ts';

/** 按实体类型把核验请求路由到对应核验器 */
export class CheckerRouter {
  private readonly checkers: Checker[] = [];

  register(checker: Checker): this {
    this.checkers.push(checker);
    return this;
  }

  registerAll(checkers: readonly Checker[]): this {
    for (const checker of checkers) this.register(checker);
    return this;
  }

  resolve(entityType: EntityType): Checker | undefined {
    return this.checkers.find((checker) => checker.entityTypes.includes(entityType));
  }

  size(): number {
    return this.checkers.length;
  }
}
