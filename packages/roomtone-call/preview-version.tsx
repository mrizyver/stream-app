import {version as sourceVersion} from '../../package.json'

export function PreviewVersion({version = sourceVersion, debug = false}: {version?: string; debug?: boolean}) {
  return <small className="preview-version">v{version}{debug && ' · Debug'}</small>
}
