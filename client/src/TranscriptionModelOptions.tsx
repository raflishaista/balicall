import {modelOptions, orderMeetingModels, SEA_LIVE_MODEL} from './modelSelection';
import {transcriptionModelDescription, transcriptionModelLabel, transcriptionModelShortTag} from './preferences';

const meetingRecommendations: Record<string, string> = {
  'qwen3-asr-0.6b-live': 'Rapat umum',
  [SEA_LIVE_MODEL]: 'Rapat bahasa Indonesia',
};

export function TranscriptionModelOptions({models}: {models:string[]}) {
  return <>{orderMeetingModels(modelOptions(models)).map(({model,disabled}) => {
    const recommendation = disabled ? '' : meetingRecommendations[model];
    const tag = transcriptionModelShortTag(model);
    return (
      <option key={model} value={model} disabled={disabled} title={transcriptionModelDescription(model) || undefined}>
        {recommendation ? recommendation + ' - ' : ''}{transcriptionModelLabel(model)}{tag ? ` (${tag})` : ''}{disabled ? ' · belum tersedia' : ''}
      </option>
    );
  })}</>;
}
