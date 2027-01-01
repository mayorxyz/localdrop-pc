import { useLocalDropStore } from '../store/useLocalDropStore';

interface StreamPlayerPickerProps {
  id?: string;
  value: string;
  disabled?: boolean;
  ariaLabel?: string;
  onChange?: (playerId: string) => void;
}

export function StreamPlayerPicker({
  id,
  value,
  disabled,
  ariaLabel,
  onChange,
}: StreamPlayerPickerProps) {
  const streamPlayerState = useLocalDropStore((s) => s.streamPlayerState);
  const setStreamPlayerPreference = useLocalDropStore((s) => s.setStreamPlayerPreference);
  const chooseCustomStreamPlayer = useLocalDropStore((s) => s.chooseCustomStreamPlayer);

  async function handleChange(rawValue: string) {
    if (rawValue === '__choose__') {
      const nextState = await chooseCustomStreamPlayer();
      if (nextState) onChange?.(nextState.preference);
      return;
    }
    const nextState = await setStreamPlayerPreference(rawValue);
    if (nextState) onChange?.(nextState.preference);
  }

  return (
    <select
      id={id}
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onChange={(e) => void handleChange(e.target.value)}
      className="h-10 w-full rounded-full border border-line/35 bg-card px-4 text-[14px] text-ink disabled:opacity-50"
    >
      {streamPlayerState.players.map((player) => (
        <option key={player.id} value={player.id}>
          {player.available ? player.name : `${player.name} (not found)`}
        </option>
      ))}
      <option value="__choose__">Choose program…</option>
    </select>
  );
}
