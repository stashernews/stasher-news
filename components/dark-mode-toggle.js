import Sun from '@/svgs/sun-fill.svg'
import Moon from '@/svgs/moon-fill.svg'
import useDarkMode from './dark-mode'
import ToggleAction from './toggle-action'

export default function DarkModeToggle () {
  const [darkMode, toggleDarkMode] = useDarkMode()
  return <ToggleAction on={darkMode} label='dark mode' Icon={darkMode ? Sun : Moon} onClick={toggleDarkMode} />
}
