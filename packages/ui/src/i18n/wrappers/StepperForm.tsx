/** StepperForm i18n 包装层 —— 遗留项 6：库内硬编码英文走包装层，不改库源码。 */
import {
  StepperForm as VendorStepperForm,
  type StepperFormProps as VendorStepperFormProps,
} from '../../vendor/kevinui/stepper-form';
import { LocaleScope } from '../LocaleScope';

export type StepperFormProps<V extends Record<string, unknown>> = VendorStepperFormProps<V>;

export function StepperForm<V extends Record<string, unknown>>(props: StepperFormProps<V>) {
  return (
    <LocaleScope>
      <VendorStepperForm submitLabel="提交" submittingLabel="提交中…" {...props} />
    </LocaleScope>
  );
}
