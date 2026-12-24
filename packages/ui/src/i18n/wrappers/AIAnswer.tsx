/**
 * AIAnswer i18n 包装层 —— 库内 "Answer" / "Related" / "Writing" / aria "Sources" 等由 LocaleScope 替换。
 */
import { AIAnswer as VendorAIAnswer, type AIAnswerProps } from '../../vendor/kevinui/ai-answer';
import { LocaleScope } from '../LocaleScope';

export type { AIAnswerProps };

export function AIAnswer(props: AIAnswerProps) {
  return (
    <LocaleScope>
      <VendorAIAnswer {...props} />
    </LocaleScope>
  );
}
