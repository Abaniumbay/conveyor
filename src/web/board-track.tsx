import { boardTrack } from "./app/derive";
import type { DashboardViewModel } from "./types";

/** The id of a station's dialog, from the station's id. */
export function stationDialogId(stationId: string): string {
  return `stage-info-${stationId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/**
 * The board's track: Backlog, every configured stage and Done as stations along one line. A station with items
 * is a large circle with its count; moving dashes lead into a station where work runs. Each station's name and
 * count open its dialog.
 */
export function Track({ model }: { model: DashboardViewModel }) {
  const stations = boardTrack(model);
  const columns = stations.map((station) => `minmax(${station.count > 0 ? 92 : 56}px,${station.weight}fr)`).join(" ");
  return (
    <nav class="track" aria-label="Stations">
      <ol class="track-stations" style={{ gridTemplateColumns: columns }}>
        {stations.map((station, index) => {
          const beltIn = station.working > 0;
          const beltOut = (stations[index + 1]?.working ?? 0) > 0;
          return (
            <li class={`track-station track-station--${station.fill}${station.count > 0 ? "" : " track-station--empty"}`} data-station={station.id} key={station.id}>
              <span class={`track-rail${beltIn ? " track-rail--belt-in" : ""}${beltOut ? " track-rail--belt-out" : ""}`} aria-hidden="true"><i class="track-dot" /></span>
              <button type="button" class="track-station-button card-open" data-dialog-open={stationDialogId(station.id)} aria-haspopup="dialog">
                {station.count > 0 && <strong class="track-count" data-board-line-count={station.id} data-board-total={station.count}>{station.count}</strong>}
                <span class="track-name">{station.name}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
