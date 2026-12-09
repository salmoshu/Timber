import linkJumpIcon from '../../assets/icons/link_jump/2.png';
import unlinkIcon from '../../assets/icons/unlink/2.png';

export interface ILinkToolIcon {
    type: 'unlink' | 'jump' | 'system';
    title: string;
    icon?: string;
    path?: string;
}

const icons: ILinkToolIcon[] = [
    {
        type: 'unlink',
        title: '断开链接',
        icon: unlinkIcon,
    },
    {
        type: 'jump',
        title: '在应用内打开链接',
        icon: linkJumpIcon,
    },
    {
        type: 'system',
        title: '使用系统浏览器打开链接',
        path: 'M14 3h7v7M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M21 3l-9 9',
    },
];

export default icons;
