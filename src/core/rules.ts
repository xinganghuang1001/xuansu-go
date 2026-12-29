/** 规则预设：与 KataGo rules 参数一一对应 */
import type { RulesPreset } from './types';

export interface RuleSpec {
  preset: RulesPreset;
  label: string;
  /** 传给 KataGo 的 rules 字段值 */
  katagoRules: string;
  superko: 'simple' | 'positional';
  scoring: 'area' | 'territory';
  suicide: 'forbidden';
}

export const RULE_SPECS: Record<RulesPreset, RuleSpec> = {
  chinese: {
    preset: 'chinese',
    label: '中国规则（数子 / 简单劫 / 禁自杀）',
    katagoRules: 'chinese',
    superko: 'simple',
    scoring: 'area',
    suicide: 'forbidden',
  },
  'chinese-ogs': {
    preset: 'chinese-ogs',
    label: '中国规则 OGS（数子 / 位置超级劫）',
    katagoRules: 'chinese-ogs',
    superko: 'positional',
    scoring: 'area',
    suicide: 'forbidden',
  },
  japanese: {
    preset: 'japanese',
    label: '日本规则（数目）',
    katagoRules: 'japanese',
    superko: 'simple',
    scoring: 'territory',
    suicide: 'forbidden',
  },
  'tromp-taylor': {
    preset: 'tromp-taylor',
    label: 'Tromp-Taylor（数子 / 位置超级劫）',
    katagoRules: 'tromp-taylor',
    superko: 'positional',
    scoring: 'area',
    suicide: 'forbidden',
  },
};

export const RULES_PRESETS: RulesPreset[] = ['chinese', 'chinese-ogs', 'japanese', 'tromp-taylor'];

export function ruleSpec(preset: RulesPreset): RuleSpec {
  return RULE_SPECS[preset] ?? RULE_SPECS.chinese;
}
